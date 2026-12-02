import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Git } from '../git.js';
import type { Grants, Pins, SnapshotLease } from '../model/snapshot.js';
import type { ProjectMembersService } from './project-members.js';
import { writeAtomic } from '../store.js';

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
export interface ExecutionBinding {
  projectId: string;
  runId: string;
  stageId: string;
  executionId: string;
  memberVersion: number;
  accessVersion: number;
  pins: Pins;
  grants: Grants;
}
type StoredLease = SnapshotLease & { projectId: string; mode: 'read' | 'write' };
type JournalEntry = { binding: ExecutionBinding; leases: StoredLease[] };
type LeaseFile = { version: 2; entries: JournalEntry[] };

export function pinKey(pins: Pins): string {
  if (!pins || typeof pins !== 'object' || Array.isArray(pins)) throw new Error('Некорректный набор ревизий');
  const keys = Object.keys(pins).sort();
  if (!keys.length) throw new Error('Набор ревизий не может быть пустым');
  const entries = keys.map((id) => {
    if (!id || !OID.test(pins[id])) throw new Error(`Нужен полный commit OID для участника ${id || '(пустой ID)'}`);
    return [id, pins[id].toLowerCase()];
  });
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}
function exact(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
function samePath(a: string, b: string): boolean {
  const left = path.resolve(a),
    right = path.resolve(b);
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}
function normalizedBinding(input: ExecutionBinding): ExecutionBinding {
  if (
    !input ||
    !/^[0-9a-f-]{36}$/i.test(input.projectId) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(input.runId) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(input.stageId) ||
    !/^[a-zA-Z0-9_-]{1,100}$/.test(input.executionId) ||
    !Number.isSafeInteger(input.memberVersion) ||
    !Number.isSafeInteger(input.accessVersion)
  )
    throw new Error('Некорректная привязка исполнения');
  pinKey(input.pins);
  const pins = Object.fromEntries(
    Object.keys(input.pins)
      .sort()
      .map((k) => [k, input.pins[k].toLowerCase()]),
  );
  if (!input.grants || typeof input.grants !== 'object' || Array.isArray(input.grants)) throw new Error('Некорректные права исполнения');
  const grants = Object.fromEntries(
    Object.keys(input.grants)
      .sort()
      .map((k) => {
        if (!Object.hasOwn(pins, k) || (input.grants[k] !== 'read' && input.grants[k] !== 'write'))
          throw new Error('Право исполнения лишнее или некорректно');
        return [k, input.grants[k]];
      }),
  );
  if (!Object.keys(grants).length) throw new Error('Исполнению не выдан ни один доступный участник');
  return { ...input, pins, grants };
}

/** Kernel-only snapshot broker. Never expose its methods through CoreApi/IPC. */
export class SnapshotsService {
  private readonly file: string;
  private readonly lockDir: string;
  constructor(
    private readonly dataDir: string,
    private readonly git: Git,
    private readonly members: ProjectMembersService,
  ) {
    this.file = path.join(dataDir, 'project-leases.json');
    this.lockDir = `${this.file}.lock`;
  }
  private read(): LeaseFile {
    if (!fs.existsSync(this.file)) return { version: 2, entries: [] };
    try {
      const x = JSON.parse(fs.readFileSync(this.file, 'utf8')) as LeaseFile;
      if (x.version !== 2 || !Array.isArray(x.entries)) throw new Error();
      for (const e of x.entries) {
        const b = normalizedBinding(e.binding);
        if (!exact(b, e.binding) || !Array.isArray(e.leases)) throw new Error();
        const expected = Object.keys(b.grants).sort();
        const got = e.leases.map((l) => l.repoId).sort();
        if (e.leases.length && !exact(expected, got)) throw new Error();
        for (const l of e.leases) {
          const mode = b.grants[l.repoId];
          const leasePath = path.join(this.dataDir, 'project-worktrees', b.projectId, b.executionId, l.repoId);
          const branch = mode === 'write' ? `harness/${b.executionId}/${l.repoId}` : null;
          if (
            l.projectId !== b.projectId ||
            l.executionId !== b.executionId ||
            l.base.toLowerCase() !== b.pins[l.repoId].toLowerCase() ||
            l.mode !== mode ||
            l.branch !== branch ||
            !samePath(l.path, leasePath)
          )
            throw new Error();
        }
      }
      return x;
    } catch {
      throw new Error('Журнал рабочих копий старый или повреждён; требуется новая авторизация');
    }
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
        if (Date.now() > until) throw new Error('Не удалось получить блокировку журнала рабочих копий', { cause: e });
        await new Promise((resolve) => setTimeout(resolve, 35));
      }
    }
    try {
      return await fn();
    } finally {
      try {
        fs.rmdirSync(this.lockDir);
      } catch {
        /* preserve unknown lock replacement */
      }
    }
  }
  private save(x: LeaseFile) {
    writeAtomic(this.file, `${JSON.stringify(x, null, 2)}\n`);
  }

  /** Trusted coordinator/test fixture only; caller supplied grants are checked against saved owner ACL. */
  async bind(input: ExecutionBinding): Promise<void> {
    const binding = normalizedBinding(input);
    await this.members.withProjectAuthority(binding.projectId, async ({ project, accessVersion, stages }) => {
      if (project.version !== binding.memberVersion || accessVersion !== binding.accessVersion)
        throw new Error('Права проекта изменились; требуется новая авторизация');
      const known = new Map(project.members.map((m) => [m.repoId, m]));
      if (!exact(Object.keys(binding.pins).sort(), [...known.keys()].sort())) throw new Error('Нужны точные SHA всех участников проекта');
      const configured = stages[binding.stageId] ?? {};
      for (const [id, mode] of Object.entries(binding.grants)) {
        const ceiling = configured[id];
        if (!ceiling || ceiling === 'none' || (mode === 'write' && ceiling !== 'write'))
          throw new Error(`Право этапа не разрешает ${mode} для ${id}`);
      }
      const alreadyBound = await this.locked(() => {
        const prior = this.read().entries.find(
          (x) => x.binding.projectId === binding.projectId && x.binding.executionId === binding.executionId,
        );
        if (!prior) return false;
        if (!exact(prior.binding, binding)) throw new Error('executionId уже связан с другой стадией, базой или политикой');
        return true;
      });
      if (alreadyBound) return;
      for (const id of Object.keys(binding.grants)) {
        const member = known.get(id)!;
        this.members.verifyMember(member);
        const actual = await this.git.revParse(member.root, binding.pins[id]);
        if (actual.toLowerCase() !== binding.pins[id]) throw new Error(`Закреплённый commit OID не подтверждён для ${id}`);
      }
      await this.locked(async () => {
        const journal = this.read();
        const prior = journal.entries.find(
          (x) => x.binding.projectId === binding.projectId && x.binding.executionId === binding.executionId,
        );
        if (prior) {
          if (!exact(prior.binding, binding)) throw new Error('executionId уже связан с другой стадией, базой или политикой');
          return;
        }
        journal.entries.push({ binding, leases: [] });
        this.save(journal);
      });
    });
  }
  async allocate(executionId: string): Promise<SnapshotLease[]> {
    const entry = this.read().entries.find((x) => x.binding.executionId === executionId);
    if (!entry) throw new Error('Доверенная привязка исполнения не найдена');
    // Keep the registry lock for authorization and every Git read/mutation so ACL revocation cannot race allocation.
    return this.members.withProjectAuthority(entry.binding.projectId, async ({ project, accessVersion, stages }) => {
      if (project.version !== entry.binding.memberVersion || accessVersion !== entry.binding.accessVersion)
        throw new Error('Состав или права изменились; исполнение отозвано');
      if (!exact(Object.keys(entry.binding.pins).sort(), project.members.map((m) => m.repoId).sort()))
        throw new Error('Состав участников изменился');
      const ceiling = stages[entry.binding.stageId] ?? {};
      for (const [id, mode] of Object.entries(entry.binding.grants))
        if (!ceiling[id] || (mode === 'write' && ceiling[id] !== 'write'))
          throw new Error('Выданные права превышают сохранённые права владельца');
      const byId = new Map(project.members.map((m) => [m.repoId, m]));
      const leases = await this.locked(async () => {
        const journal = this.read(),
          current = journal.entries.find((x) => x.binding.executionId === executionId)!;
        if (!exact(current.binding, entry.binding)) throw new Error('Привязка исполнения изменилась');
        if (current.leases.length) return current.leases;
        const root = path.join(this.dataDir, 'project-worktrees', entry.binding.projectId, executionId);
        current.leases = Object.entries(entry.binding.grants).map(([repoId, mode]) => ({
          projectId: entry.binding.projectId,
          executionId,
          repoId,
          path: path.join(root, repoId),
          branch: mode === 'write' ? `harness/${executionId}/${repoId}` : null,
          base: entry.binding.pins[repoId],
          mode,
        }));
        this.save(journal);
        return current.leases;
      });
      for (const l of leases) {
        const member = byId.get(l.repoId)!;
        this.members.verifyMember(member);
        const actualBase = await this.git.revParse(member.root, l.base);
        if (actualBase.toLowerCase() !== l.base.toLowerCase())
          throw new Error(`Закреплённая база участника ${l.repoId} больше не подтверждается`);
        if (fs.existsSync(l.path)) {
          if (
            !(await this.git.worktreeExists(member.root, l.path)) ||
            path.resolve(fs.realpathSync.native(l.path)) !== path.resolve(l.path) ||
            !samePath(await this.git.commonDir(l.path), member.commonDir) ||
            (await this.git.head(l.path)).toLowerCase() !== l.base.toLowerCase() ||
            (await this.git.currentBranch(l.path)) !== l.branch
          )
            throw new Error(`Арендованный путь не соответствует привязке: ${l.path}`);
        } else if (l.branch) await this.git.addWorktree(member.root, l.path, l.branch, l.base);
        else await this.git.addDetachedWorktree(member.root, l.path, l.base);
      }
      return leases.map(({ projectId: _p, mode: _m, ...l }) => l);
    });
  }
  async seal(executionId: string): Promise<Pins> {
    const journal = this.read(),
      entry = journal.entries.find((x) => x.binding.executionId === executionId);
    if (!entry || !entry.leases.length) throw new Error('Аренды этого исполнения не найдены');
    return this.members.withProjectAuthority(entry.binding.projectId, async ({ project, accessVersion, stages }) => {
      if (project.version !== entry.binding.memberVersion || accessVersion !== entry.binding.accessVersion)
        throw new Error('Состав или права изменились; исполнение отозвано');
      const ceiling = stages[entry.binding.stageId] ?? {};
      for (const [id, mode] of Object.entries(entry.binding.grants))
        if (!ceiling[id] || (mode === 'write' && ceiling[id] !== 'write'))
          throw new Error('Выданные права превышают сохранённые права владельца');
      if (!exact(Object.keys(entry.binding.pins).sort(), project.members.map((m) => m.repoId).sort()))
        throw new Error('Состав участников изменился');
      const byId = new Map(project.members.map((m) => [m.repoId, m]));
      const candidate: Record<string, string> = { ...entry.binding.pins };
      for (const l of entry.leases) {
        const m = byId.get(l.repoId)!;
        this.members.verifyMember(m);
        if (!fs.existsSync(l.path) || !(await this.git.worktreeExists(m.root, l.path)))
          throw new Error(`Рабочая копия отсутствует: ${l.path}`);
        if (
          path.resolve(fs.realpathSync.native(l.path)) !== path.resolve(l.path) ||
          !samePath(await this.git.commonDir(l.path), m.commonDir)
        )
          throw new Error(`Физическая идентичность рабочей копии изменилась: ${l.repoId}`);
        const branch = await this.git.currentBranch(l.path);
        if (branch !== l.branch) throw new Error(`Ветка или detached HEAD не совпадает с арендой ${l.repoId}`);
        const head = await this.git.head(l.path);
        if (l.mode === 'read') {
          if (head.toLowerCase() !== l.base.toLowerCase() || !(await this.git.cleanWorktree(l.path)))
            throw new Error(`Участник только для чтения был изменён: ${l.repoId}`);
        } else {
          if (!(await this.git.isAncestor(m.root, l.base, head))) throw new Error(`Коммит ${l.repoId} не происходит от закреплённой базы`);
          if (!(await this.git.cleanWorktree(l.path))) throw new Error(`Незакоммиченные изменения в аренде ${l.repoId}`);
          candidate[l.repoId] = head.toLowerCase();
        }
      }
      pinKey(candidate);
      return candidate;
    });
  }
}
