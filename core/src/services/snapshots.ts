import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Git } from '../git.js';
import type { Pins, Grants, SnapshotLease } from '../model/snapshot.js';
import type { ProjectMembers } from '../model/project.js';
import type { ProjectMembersService } from './project-members.js';
import { writeAtomic } from '../store.js';

const OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
type LeaseFile = { version: 1; leases: (SnapshotLease & { projectId: string; mode: 'read' | 'write' })[] };

export function pinKey(pins: Pins): string {
  if (!pins || typeof pins !== 'object' || Array.isArray(pins)) throw new Error('Некорректный набор ревизий');
  const entries = Object.keys(pins)
    .sort()
    .map((id) => {
      if (!id || !OID.test(pins[id])) throw new Error(`Нужен полный commit OID для участника ${id || '(пустой ID)'}`);
      return [id, pins[id].toLowerCase()];
    });
  return crypto.createHash('sha256').update(JSON.stringify(entries)).digest('hex');
}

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
    if (!fs.existsSync(this.file)) return { version: 1, leases: [] };
    try {
      const x = JSON.parse(fs.readFileSync(this.file, 'utf8')) as LeaseFile;
      if (x.version !== 1 || !Array.isArray(x.leases)) throw new Error();
      const seen = new Set<string>();
      for (const l of x.leases) {
        if (
          !/^[0-9a-f-]{36}$/i.test(l.projectId) ||
          !/^[a-zA-Z0-9_-]{1,100}$/.test(l.executionId) ||
          !/^[0-9a-f-]{36}$/i.test(l.repoId) ||
          !path.isAbsolute(l.path) ||
          !OID.test(l.base) ||
          (l.mode !== 'read' && l.mode !== 'write')
        )
          throw new Error();
        const key = `${l.projectId}/${l.executionId}/${l.repoId}`;
        const expectedPath = path.resolve(this.dataDir, 'project-worktrees', l.projectId, l.executionId, l.repoId);
        const expectedBranch = l.mode === 'write' ? `harness/${l.executionId}/${l.repoId}` : null;
        if (seen.has(key) || path.resolve(l.path) !== expectedPath || l.branch !== expectedBranch) throw new Error();
        seen.add(key);
      }
      return x;
    } catch {
      throw new Error('Журнал рабочих копий повреждён; операции остановлены');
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
        /* leave a stale lock visible rather than deleting an unknown replacement */
      }
    }
  }
  private save(x: LeaseFile) {
    writeAtomic(this.file, `${JSON.stringify(x, null, 2)}\n`);
  }

  private async currentMembers(projectId: string): Promise<ProjectMembers> {
    const p = this.members.getMembers(projectId);
    // Verify the stored path still points at the same physical Git repository before reading HEAD or paths.
    for (const m of p.members) {
      this.members.verifyMember(m);
    }
    return p;
  }

  async pin(projectId: string, refs: Record<string, string>): Promise<Pins> {
    const p = await this.currentMembers(projectId);
    const expected = Object.fromEntries(p.members.map((m) => [m.repoId, true]));
    if (!refs || Object.keys(refs).some((id) => !expected[id]) || !Object.keys(refs).length)
      throw new Error('Список участников снимка пуст или содержит незарегистрированный ID');
    const pins: Record<string, string> = {};
    for (const [id, ref] of Object.entries(refs)) {
      if (!OID.test(ref)) throw new Error(`Для ${id} передайте полный commit OID`);
      const member = p.members.find((m) => m.repoId === id)!;
      const actual = await this.git.revParse(member.root, ref);
      if (actual.toLowerCase() !== ref.toLowerCase()) throw new Error(`Ревизия участника ${id} не совпала с переданным OID`);
      pins[id] = actual.toLowerCase();
    }
    pinKey(pins);
    return pins;
  }

  async allocate(projectId: string, executionId: string, pins: Pins, grants: Grants): Promise<SnapshotLease[]> {
    if (!/^[a-zA-Z0-9_-]{1,100}$/.test(executionId)) throw new Error('Некорректный executionId');
    pinKey(pins);
    const p = await this.currentMembers(projectId);
    const byId = new Map(p.members.map((m) => [m.repoId, m]));
    if (
      !Object.keys(pins).length ||
      Object.keys(pins).some((id) => !byId.has(id)) ||
      Object.keys(grants).some((id) => !Object.hasOwn(pins, id))
    )
      throw new Error('Снимок или права содержат неизвестного участника');
    for (const id of Object.keys(pins)) {
      if (!OID.test(pins[id])) throw new Error(`Неполная ревизия ${id}`);
      if (grants[id] !== undefined && grants[id] !== 'read' && grants[id] !== 'write') throw new Error(`Некорректное право для ${id}`);
    }
    const leases = await this.locked(async () => {
      const journal = this.read();
      const prior = journal.leases.filter((l) => l.projectId === projectId && l.executionId === executionId);
      if (prior.length) {
        if (prior.some((l) => l.mode !== grants[l.repoId] || pins[l.repoId] !== l.base))
          throw new Error('executionId уже выделен с другим снимком или набором прав');
        return prior.map(({ projectId: _p, mode: _m, ...l }) => l);
      }
      const root = path.join(this.dataDir, 'project-worktrees', projectId, executionId);
      const next = Object.entries(grants).map(([repoId, mode]): SnapshotLease & { projectId: string; mode: 'read' | 'write' } => {
        const branch = mode === 'write' ? `harness/${executionId}/${repoId}` : null;
        return { projectId, executionId, repoId, path: path.join(root, repoId), branch, base: pins[repoId], mode };
      });
      journal.leases.push(...next);
      this.save(journal); // Durable reservation precedes every worktree mutation.
      return next.map(({ projectId: _p, mode: _m, ...l }) => l);
    });
    for (const lease of leases) {
      const member = byId.get(lease.repoId)!;
      if (fs.existsSync(lease.path)) {
        if (
          !(await this.git.worktreeExists(member.root, lease.path)) ||
          (await this.git.head(lease.path)).toLowerCase() !== lease.base.toLowerCase()
        )
          throw new Error(`Арендованный путь занят неизвестной или изменённой рабочей копией: ${lease.path}`);
        const branch = await this.git.currentBranch(lease.path);
        if (branch !== lease.branch) throw new Error(`Ветка существующей аренды не совпадает: ${lease.path}`);
        continue;
      }
      if (lease.branch) await this.git.addWorktree(member.root, lease.path, lease.branch, lease.base);
      else await this.git.addDetachedWorktree(member.root, lease.path, lease.base);
    }
    return leases;
  }

  async seal(projectId: string, executionId: string, bases: Pins): Promise<Pins> {
    pinKey(bases);
    const p = await this.currentMembers(projectId);
    const ids = new Set(p.members.map((m) => m.repoId));
    if (!Object.keys(bases).length || Object.keys(bases).some((id) => !ids.has(id)))
      throw new Error('Базовый снимок содержит неизвестного участника');
    const all = this.read().leases.filter((l) => l.projectId === projectId && l.executionId === executionId);
    if (!all.length) throw new Error('Аренды этого исполнения не найдены');
    const candidate: Record<string, string> = { ...bases };
    for (const l of all) {
      const m = p.members.find((x) => x.repoId === l.repoId);
      if (!m || bases[l.repoId]?.toLowerCase() !== l.base.toLowerCase()) throw new Error(`База аренды ${l.repoId} изменилась`);
      if (!fs.existsSync(l.path) || !(await this.git.worktreeExists(m.root, l.path)))
        throw new Error(`Рабочая копия аренды отсутствует: ${l.path}`);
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
  }
}
