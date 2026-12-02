import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { exec, run } from './proc.js';
import type { DiffFile, DiffMedia } from './types.js';

/** Картинки и видео, которые окно умеет показать в диффе, — по расширению. */
const MEDIA: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  ico: 'image/x-icon',
  mp4: 'video/mp4',
  m4v: 'video/mp4',
  webm: 'video/webm',
  mov: 'video/quicktime',
  ogv: 'video/ogg',
};
/** Больше — не тащим в окно: дифф ходит по IPC целиком. */
const MEDIA_LIMIT = { image: 8 * 1024 * 1024, video: 30 * 1024 * 1024 };

export function mediaType(file: string): string | null {
  return MEDIA[path.extname(file).slice(1).toLowerCase()] ?? null;
}

/** Обе версии медиафайла для диффа; null — это не картинка и не видео. */
function diffMedia(file: string, original: Buffer | null, modified: Buffer | null): DiffMedia | null {
  const type = mediaType(file);
  if (!type) return null;
  const limit = MEDIA_LIMIT[type.startsWith('video/') ? 'video' : 'image'];
  let tooLarge = false;
  const bytes = (b: Buffer | null) => {
    if (!b?.length) return undefined;
    if (b.length > limit) {
      tooLarge = true;
      return undefined;
    }
    return new Uint8Array(b.buffer, b.byteOffset, b.length);
  };
  const m: DiffMedia = { mime: type, original: bytes(original), modified: bytes(modified) };
  if (tooLarge) m.tooLarge = true;
  return m;
}

/** Очередь операций по worktree: дифф для окна и коммит стадии не должны одновременно брать index.lock. */
/** Вывод git status --porcelain -z: пути как есть, без кавычек; у переименования следом идёт старый путь. */
export function parseStatusZ(out: string): string[] {
  const parts = out.split('\0');
  const files: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (parts[i].length < 4) continue;
    files.push(parts[i].slice(3));
    if (/[RC]/.test(parts[i].slice(0, 2))) i++;
  }
  return files;
}

const queues = new Map<string, Promise<unknown>>();
function serialized<T>(key: string, fn: () => Promise<T>): Promise<T> {
  const k = path.resolve(key);
  const prev = queues.get(k) ?? Promise.resolve();
  const next = prev.then(fn);
  // Хвост очереди никогда не отклоняется: ошибку получает вызвавший, а тут она стала бы необработанной.
  const tail: Promise<unknown> = next
    .catch(() => {})
    .finally(() => {
      if (queues.get(k) === tail) queues.delete(k);
    });
  queues.set(k, tail);
  return next;
}

export class Git {
  constructor(
    private bin: string,
    private env: NodeJS.ProcessEnv,
  ) {}

  /** git с повтором, если index.lock держит посторонний процесс (IDE, другой git). */
  private async git(cwd: string, args: string[], timeoutMs?: number): Promise<string> {
    for (let i = 0; ; i++) {
      try {
        return await exec(this.bin, args, cwd, this.env, timeoutMs);
      } catch (e) {
        if (i >= 5 || !String((e as Error).message).includes('index.lock')) throw e;
        await new Promise((r) => setTimeout(r, 400 * (i + 1)));
      }
    }
  }

  async isRepo(dir: string): Promise<boolean> {
    const r = await run(this.bin, ['rev-parse', '--is-inside-work-tree'], { cwd: dir, env: this.env, timeoutMs: 10_000 });
    return r.code === 0 && r.stdout.trim() === 'true';
  }

  async topLevel(dir: string): Promise<string> {
    return (await this.git(dir, ['rev-parse', '--show-toplevel'])).trim();
  }

  /** Корень репозитория, внутри которого лежит папка, — если сама папка не корень (подпапка чужого репозитория). */
  async enclosingRoot(dir: string): Promise<string | null> {
    const root = await this.topLevel(dir);
    // native раскрывает короткие имена Windows (RUNNER~1 → runneradmin): git отдаёт корень с полными именами,
    // и без этого сама папка-корень выглядела бы подпапкой чужого репозитория. Регистр на Windows не различается.
    const real = (p: string) => {
      let resolved: string;
      try {
        resolved = fs.realpathSync.native(p);
      } catch {
        resolved = path.resolve(p);
      }
      return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
    };
    return real(root) === real(dir) ? null : root;
  }

  /**
   * Сделать папку репозиторием с первым коммитом: git init (ветка main), .gitignore, если его нет, и коммит всего, что есть.
   * Уже репозиторий с коммитами — ничего не трогаем. Возвращает коммит.
   */
  async initRepo(dir: string, gitignore: string): Promise<string> {
    const own = (await this.isRepo(dir)) && !(await this.enclosingRoot(dir));
    if (own) {
      const head = await this.head(dir).catch(() => '');
      if (head) return head;
    } else {
      await this.git(dir, ['init', '-q']);
      // Без -b: старые git его не знают. Ветка ещё не родилась — просто называем её main.
      await this.git(dir, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    }
    const ignore = path.join(dir, '.gitignore');
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, gitignore);
    await this.git(dir, ['add', '-A'], 120_000);
    const identity = await this.identity(dir);
    await this.git(dir, [...identity, 'commit', '-q', '--allow-empty', '--no-verify', '-m', 'Первый коммит'], 120_000);
    return this.head(dir);
  }

  /**
   * Снимок рабочей копии отдельным коммитом поверх HEAD: правки, удаления и новые файлы (кроме игнорируемых).
   * Через временный индекс — индекс, файлы и ветки проекта не меняются; коммит ни на какую ветку не ставится.
   */
  async snapshotWorkingTree(repo: string, message: string): Promise<string> {
    const index = path.join(os.tmpdir(), `purpleflow-index-${process.pid}-${Date.now()}`);
    const env = {
      ...this.env,
      GIT_INDEX_FILE: index,
      GIT_AUTHOR_NAME: 'PurpleFlow',
      GIT_AUTHOR_EMAIL: 'purpleflow@localhost',
      GIT_COMMITTER_NAME: 'PurpleFlow',
      GIT_COMMITTER_EMAIL: 'purpleflow@localhost',
    };
    try {
      const head = await this.head(repo);
      await exec(this.bin, ['read-tree', head], repo, env, 60_000);
      await exec(this.bin, ['add', '-A'], repo, env, 120_000);
      const tree = (await exec(this.bin, ['write-tree'], repo, env, 60_000)).trim();
      return (await exec(this.bin, ['commit-tree', tree, '-p', head, '-m', message], repo, env, 60_000)).trim();
    } finally {
      fs.rmSync(index, { force: true });
    }
  }

  /** Общий предок двух коммитов — от него считается дифф ветки. */
  async mergeBase(repo: string, a: string, b: string): Promise<string> {
    return (await this.git(repo, ['merge-base', a, b])).trim();
  }

  /** Первый родитель коммита; у самого первого коммита его нет — null. */
  async parentOf(repo: string, hash: string): Promise<string | null> {
    const out = await run(this.bin, ['rev-parse', '--verify', '--quiet', `${hash}^1`], { cwd: repo, env: this.env, timeoutMs: 10_000 });
    return out.code === 0 ? out.stdout.trim() : null;
  }

  async head(dir: string): Promise<string> {
    return (await this.git(dir, ['rev-parse', 'HEAD'])).trim();
  }

  /** Absolute shared Git directory, used to identify a repository across its worktrees. */
  async commonDir(dir: string): Promise<string> {
    return path.resolve(dir, (await this.git(dir, ['rev-parse', '--git-common-dir'])).trim());
  }

  /** Detached worktree at an exact commit; does not create or move a branch. */
  async addDetachedWorktree(repo: string, worktreePath: string, base: string): Promise<void> {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    await this.git(repo, ['worktree', 'add', '--detach', worktreePath, base], 120_000);
  }

  async isAncestor(repo: string, base: string, candidate: string): Promise<boolean> {
    return (
      (await run(this.bin, ['merge-base', '--is-ancestor', base, candidate], { cwd: repo, env: this.env, timeoutMs: 20_000 })).code === 0
    );
  }

  async cleanWorktree(dir: string): Promise<boolean> {
    return !(await this.git(dir, ['status', '--porcelain', '--untracked-files=all'])).trim();
  }

  /**
   * Новая worktree на ветке purpleflow/<id> от HEAD пользователя.
   * Рабочая копия пользователя не меняется: ни checkout, ни stash.
   */
  async addWorktree(repo: string, worktreePath: string, branch: string, base: string): Promise<void> {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    await this.git(repo, ['worktree', 'add', '-b', branch, worktreePath, base], 120_000);
  }

  /** Worktree на уже существующей ветке (рабочая копия прогона удалена, а ветка осталась). */
  async addWorktreeAt(repo: string, worktreePath: string, branch: string): Promise<void> {
    fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
    await this.git(repo, ['worktree', 'prune']).catch(() => undefined);
    await this.git(repo, ['worktree', 'add', worktreePath, branch], 120_000);
  }

  async checkout(dir: string, branch: string): Promise<void> {
    await this.git(dir, ['checkout', branch]);
  }

  /** Подтянуть чужие коммиты в ветку PR (предложения ревьюера, правки на GitHub) — только перемоткой. */
  async pullFastForward(dir: string, branch: string): Promise<'updated' | 'same' | 'diverged' | 'no-remote'> {
    const before = await this.head(dir);
    try {
      await this.git(dir, ['fetch', 'origin', branch], 120_000);
    } catch {
      return 'no-remote';
    }
    try {
      await this.git(dir, ['merge', '--ff-only', 'FETCH_HEAD']);
    } catch {
      return 'diverged';
    }
    return (await this.head(dir)) === before ? 'same' : 'updated';
  }

  /** Влить ref в текущую ветку. Конфликты не отменяются — слияние остаётся незавершённым, файлы с маркерами. */
  async mergeRef(dir: string, ref: string, message: string): Promise<{ conflicts: string[]; changed: boolean }> {
    const before = await this.head(dir);
    const identity = await this.identity(dir);
    const r = await run(this.bin, [...identity, 'merge', '--no-ff', '--no-edit', '-m', message, ref], {
      cwd: dir,
      env: this.env,
      timeoutMs: 120_000,
    });
    if (r.code === 0) return { conflicts: [], changed: (await this.head(dir)) !== before };
    const u = await run(this.bin, ['diff', '--name-only', '--diff-filter=U'], { cwd: dir, env: this.env });
    const conflicts = u.stdout
      .split('\n')
      .map((x) => x.trim())
      .filter(Boolean);
    if (!conflicts.length) throw new Error(`git merge ${ref} не прошёл: ${(r.stderr || r.stdout).trim().split('\n').slice(-3).join(' ')}`);
    return { conflicts, changed: true };
  }

  async fetchRef(dir: string, ref: string): Promise<void> {
    await this.git(dir, ['fetch', 'origin', ref], 120_000);
  }

  /** Текущая ветка рабочей копии (null — detached HEAD). */
  async currentBranch(dir: string): Promise<string | null> {
    const r = await run(this.bin, ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: dir, env: this.env });
    if (r.code !== 0 && (r.code !== 1 || r.stderr.trim())) throw new Error(`Не удалось проверить symbolic-ref HEAD: ${r.stderr.trim()}`);
    return r.stdout.trim() || null;
  }

  /** Full symbolic target; null only for a confirmed detached HEAD. */
  async symbolicRef(dir: string): Promise<string | null> {
    const r = await run(this.bin, ['symbolic-ref', '--quiet', 'HEAD'], { cwd: dir, env: this.env });
    if (r.code === 1 && !r.stderr.trim()) return null;
    if (r.code !== 0) throw new Error(`Не удалось проверить symbolic-ref HEAD: ${r.stderr.trim()}`);
    const ref = r.stdout.trim();
    if (!ref.startsWith('refs/')) throw new Error('Git вернул некорректную полную ссылку HEAD');
    return ref;
  }

  /** Отпечаток состояния репозитория: HEAD и незакоммиченные изменения — сравнить «до» и «после», не меняя index. */
  async fingerprint(dir: string): Promise<string> {
    const head = (await this.git(dir, ['rev-parse', 'HEAD']).catch(() => '')).trim();
    const status = await this.git(dir, ['--no-optional-locks', 'status', '--porcelain']);
    return `${head}\n${status}`;
  }

  /** Незакоммиченные изменения рабочей копии, включая неотслеживаемые файлы. */
  /** Файлы рабочей копии: отслеживаемые и новые, без игнорируемых. */
  /** Отслеживаемые git файлы в этих каталогах (пути от корня). */
  async trackedIn(dir: string, paths: string[]): Promise<string[]> {
    const out = await this.git(dir, ['--no-optional-locks', 'ls-files', '-z', '--', ...paths]);
    return out.split('\0').filter(Boolean);
  }

  async listFiles(dir: string): Promise<string[]> {
    const out = await this.git(dir, ['--no-optional-locks', 'ls-files', '--cached', '--others', '--exclude-standard', '-z']);
    return [...new Set(out.split('\0').filter(Boolean))];
  }

  /** Есть правки отслеживаемых файлов (новые файлы не в счёт: checkout их не трогает). */
  async hasTrackedChanges(dir: string): Promise<boolean> {
    return Boolean((await this.git(dir, ['status', '--porcelain', '--untracked-files=no'])).trim());
  }

  async dirtyFiles(dir: string): Promise<string[]> {
    return parseStatusZ(await this.git(dir, ['status', '--porcelain', '-z', '--untracked-files=all']));
  }

  /** Спрятать все незакоммиченные изменения, включая неотслеживаемые файлы; вернуть их — git stash pop. */
  async stashAll(dir: string, message: string): Promise<void> {
    await this.git(dir, ['stash', 'push', '--include-untracked', '-m', message], 60_000);
  }

  /** Автор коммита, если в репозитории он не настроен: коммит важнее красивой подписи. */
  private async identity(dir: string): Promise<string[]> {
    const hasUser = (await run(this.bin, ['config', 'user.email'], { cwd: dir, env: this.env })).stdout.trim();
    return hasUser ? [] : ['-c', 'user.name=PurpleFlow', '-c', 'user.email=purpleflow@localhost'];
  }

  /**
   * refs/stash один на все worktree репозитория: параллельные прогоны иначе брали бы чужую запись —
   * «верхняя после push» и номер stash@{n} верны, только пока никто другой не пишет.
   */
  private async stashLock(dir: string): Promise<string> {
    const common = (await this.git(dir, ['rev-parse', '--git-common-dir'])).trim();
    return `${path.resolve(dir, common)}#stash`;
  }

  /**
   * Спрятать изменения рабочей копии, кроме перечисленных путей (файлы прогона, .env), и вернуть ссылку на stash.
   * null — прятать нечего.
   */
  async stashExcept(dir: string, message: string, keep: string[]): Promise<string | null> {
    if (!(await this.dirtyFiles(dir)).length) return null;
    return serialized(await this.stashLock(dir), async () => {
      const before = (await this.git(dir, ['stash', 'list', '--format=%H'])).trim().split('\n')[0] ?? '';
      await this.git(
        dir,
        ['stash', 'push', '--include-untracked', '-m', message, '--', '.', ...keep.map((k) => `:(glob,exclude)${k}`)],
        60_000,
      );
      const top = (await this.git(dir, ['stash', 'list', '--format=%H'])).trim().split('\n')[0] ?? '';
      return top && top !== before ? top : null;
    });
  }

  /** Вернуть изменения из stash по ссылке и убрать его из списка. */
  async restoreStash(dir: string, sha: string): Promise<void> {
    return serialized(await this.stashLock(dir), async () => {
      await this.git(dir, ['stash', 'apply', sha], 60_000);
      const list = (await this.git(dir, ['stash', 'list', '--format=%gd %H'])).trim().split('\n');
      const ref = list.find((l) => l.endsWith(` ${sha}`))?.split(' ')[0];
      if (ref) await this.git(dir, ['stash', 'drop', ref]);
    });
  }

  /** Отменить все незакоммиченные изменения: правки отслеживаемых файлов и новые файлы. Игнорируемые (.env, node_modules) не трогаем. */
  async discardAll(dir: string): Promise<void> {
    await this.git(dir, ['reset', '--hard', 'HEAD'], 60_000);
    await this.git(dir, ['clean', '-fd'], 60_000);
  }

  /** Режим «ветка»: новая ветка от base прямо в рабочей копии пользователя. */
  async checkoutNewBranch(repo: string, branch: string, base: string): Promise<void> {
    await this.git(repo, ['checkout', '-b', branch, base], 60_000);
  }

  /** Дифф между двумя коммитами — для завершённого прогона, когда рабочая копия уже на другой ветке. */
  async diffCommits(repo: string, base: string, head: string, skip: (path: string) => boolean = () => false): Promise<DiffFile[]> {
    const out = await this.git(repo, ['diff', '--name-status', '-M', '-z', base, head]);
    const parts = out.split('\0').filter(Boolean);
    const files: DiffFile[] = [];
    for (let i = 0; i < parts.length;) {
      const code = parts[i++];
      const st = code[0] as DiffFile['status'];
      const oldPath = parts[i++];
      const newPath = st === 'R' ? parts[i++] : oldPath;
      if (skip(newPath)) continue;
      const original = st === 'A' ? '' : await this.show(repo, base, oldPath);
      const modified = st === 'D' ? '' : await this.show(repo, head, newPath);
      const binary = original.includes('\0') || modified.includes('\0');
      const media =
        binary && mediaType(newPath)
          ? diffMedia(
              newPath,
              st === 'A' ? null : await this.showBuffer(repo, base, oldPath),
              st === 'D' ? null : await this.showBuffer(repo, head, newPath),
            )
          : null;
      files.push({
        path: newPath,
        status: st === 'A' || st === 'M' || st === 'D' || st === 'R' ? st : 'M',
        original: binary ? '' : original,
        modified: binary ? '' : modified,
        binary,
        ...(media ? { media } : {}),
      });
    }
    return files;
  }

  /** Файлы каталога в коммите (пути от корня репозитория). */
  async listAt(repo: string, rev: string, dir: string): Promise<string[]> {
    const r = await run(this.bin, ['ls-tree', '-r', '--name-only', rev, '--', dir], { cwd: repo, env: this.env, timeoutMs: 20_000 });
    return r.code === 0
      ? r.stdout
          .split('\n')
          .map((x) => x.trim())
          .filter(Boolean)
      : [];
  }

  /** Убрать worktree прогона (вместе с незакоммиченным в ней). */
  async removeWorktree(repo: string, worktreePath: string): Promise<void> {
    await run(this.bin, ['worktree', 'remove', '--force', worktreePath], { cwd: repo, env: this.env, timeoutMs: 60_000 });
    fs.rmSync(worktreePath, { recursive: true, force: true });
    await run(this.bin, ['worktree', 'prune'], { cwd: repo, env: this.env });
  }

  async deleteBranch(repo: string, branch: string): Promise<void> {
    await this.git(repo, ['branch', '-D', branch]);
  }

  async worktreeExists(repo: string, worktreePath: string): Promise<boolean> {
    if (!fs.existsSync(worktreePath)) return false;
    const out = await this.git(repo, ['worktree', 'list', '--porcelain']).catch(() => '');
    const norm = (p: string) => path.resolve(p).toLowerCase();
    return out.split('\n').some((l) => l.startsWith('worktree ') && norm(l.slice(9)) === norm(worktreePath));
  }

  /**
   * Дифф ветки против базового коммита, включая новые неотслеживаемые файлы.
   * Только читает: index не трогает — агент может в это время работать в той же рабочей копии.
   */
  diff(worktree: string, base: string, skip: (path: string) => boolean = () => false): Promise<DiffFile[]> {
    return serialized(worktree, () => this.diffUnsafe(worktree, base, skip));
  }

  /** Новые файлы, которых git ещё не видит, — без записи в index. */
  private async untracked(worktree: string): Promise<string[]> {
    const out = await this.git(worktree, ['--no-optional-locks', 'ls-files', '--others', '--exclude-standard', '-z']);
    return out.split('\0').filter(Boolean);
  }

  private async diffUnsafe(worktree: string, base: string, skip: (path: string) => boolean): Promise<DiffFile[]> {
    const tracked = await this.git(worktree, ['--no-optional-locks', 'diff', '--name-status', '-M', '-z', base]);
    const out = tracked + (await this.untracked(worktree)).map((f) => `A\0${f}\0`).join('');
    const parts = out.split('\0').filter(Boolean);
    const files: DiffFile[] = [];
    for (let i = 0; i < parts.length;) {
      const code = parts[i++];
      const st = code[0] as DiffFile['status'];
      let oldPath: string;
      let newPath: string;
      if (st === 'R') {
        oldPath = parts[i++];
        newPath = parts[i++];
      } else {
        oldPath = newPath = parts[i++];
      }
      if (skip(newPath)) continue;
      const original = st === 'A' ? '' : await this.show(worktree, base, oldPath);
      const full = path.join(worktree, newPath);
      // Новая папка-ссылка или вложенный репозиторий (create-next-app) — не файл: чтение уронило бы весь дифф.
      const kind = st === 'D' ? null : fs.lstatSync(full, { throwIfNoEntry: false });
      const notFile = Boolean(kind && !kind.isFile());
      const modified = kind?.isFile() ? fs.readFileSync(full, 'utf8') : '';
      const binary = notFile || original.includes('\0') || modified.includes('\0');
      const media =
        binary && !notFile && mediaType(newPath)
          ? diffMedia(
              newPath,
              st === 'A' ? null : await this.showBuffer(worktree, base, oldPath),
              kind?.isFile() ? fs.readFileSync(full) : null,
            )
          : null;
      files.push({
        path: newPath,
        status: st === 'A' || st === 'M' || st === 'D' || st === 'R' ? st : 'M',
        original: binary ? '' : original,
        modified: binary ? '' : modified,
        binary,
        ...(media ? { media } : {}),
      });
    }
    return files;
  }

  /** Пути изменённых файлов против базового коммита, включая новые неотслеживаемые. Только читает, index не трогает. */
  changedFiles(worktree: string, base: string): Promise<string[]> {
    return serialized(worktree, async () => {
      const out = await this.git(worktree, ['--no-optional-locks', 'diff', '--name-only', '-z', base]);
      return [...new Set([...out.split('\0').filter(Boolean), ...(await this.untracked(worktree))])];
    });
  }

  /** Вернуть файлы к состоянию base: изменённые — из base, новые — удалить. */
  restoreFromBase(worktree: string, base: string, files: string[]): Promise<void> {
    return serialized(worktree, async () => {
      for (const f of files) {
        const inBase = (await run(this.bin, ['cat-file', '-e', `${base}:${f}`], { cwd: worktree, env: this.env })).code === 0;
        if (inBase) await this.git(worktree, ['checkout', base, '--', f]);
        else {
          await run(this.bin, ['reset', '-q', '--', f], { cwd: worktree, env: this.env });
          fs.rmSync(path.join(worktree, f), { force: true, recursive: true });
        }
      }
    });
  }

  /**
   * Снимок рабочей копии вместе с новыми файлами — коммитом в отдельный ref (refs/purpleflow/…).
   * Ветку, index и файлы не трогает: работу до отката можно достать потом через `git checkout <ref> -- .`.
   */
  snapshot(worktree: string, ref: string, message: string): Promise<string> {
    return serialized(worktree, async () => {
      const index = path.join(os.tmpdir(), `purpleflow-index-${process.pid}-${Date.now()}`);
      const env = { ...this.env, GIT_INDEX_FILE: index };
      try {
        await exec(this.bin, ['read-tree', 'HEAD'], worktree, env);
        await exec(this.bin, ['add', '-A'], worktree, env, 60_000);
        const tree = (await exec(this.bin, ['write-tree'], worktree, env)).trim();
        const identity = await this.identity(worktree);
        const commit = (await exec(this.bin, [...identity, 'commit-tree', tree, '-p', 'HEAD', '-m', message], worktree, env)).trim();
        await this.git(worktree, ['update-ref', ref, commit]);
        return commit;
      } finally {
        fs.rmSync(index, { force: true });
      }
    });
  }

  /** Имена файлов, изменённых между двумя коммитами. */
  async namesBetween(repo: string, base: string, head: string): Promise<string[]> {
    const out = await this.git(repo, ['diff', '--name-only', '-z', base, head]);
    return out.split('\0').filter(Boolean);
  }

  /** Сколько коммитов в head, которых нет в base (насколько head ушла вперёд). */
  async countAhead(repo: string, base: string, head: string): Promise<number> {
    return Number((await this.git(repo, ['rev-list', '--count', `${base}..${head}`])).trim()) || 0;
  }

  /**
   * Файлы, которые дали бы конфликт при слиянии ours и theirs, — без рабочей копии и без изменений (git merge-tree, git ≥ 2.38).
   * null — git старый или merge-tree не справился: тогда точного ответа нет.
   */
  async mergeConflicts(repo: string, ours: string, theirs: string): Promise<string[] | null> {
    const r = await run(this.bin, ['merge-tree', '--write-tree', '--name-only', '--no-messages', '-z', ours, theirs], {
      cwd: repo,
      env: this.env,
      timeoutMs: 60_000,
    });
    if (r.code === 0) return [];
    if (r.code !== 1) return null;
    // Первая запись — дерево результата, дальше — пути с конфликтом.
    return [...new Set(r.stdout.split('\0').slice(1).filter(Boolean))];
  }

  /** Унифицированный дифф текстом — для промпта ревьюера. */
  diffText(worktree: string, base: string, excludeGlobs: string[] = [], prefix?: string): Promise<string> {
    return serialized(worktree, async () => {
      await this.git(worktree, ['add', '-A', '-N']);
      // prefix — папка репозитория в проекте из нескольких: пути в диффе от общей рабочей папки.
      const pre = prefix ? [`--src-prefix=a/${prefix}/`, `--dst-prefix=b/${prefix}/`] : [];
      // quotepath: иначе кириллица в путях приходит восьмеричными кодами в кавычках, и splitDiff не узнаёт файл.
      const args = ['-c', 'core.quotepath=off', 'diff', '-M', ...pre, base, '--', '.', ...excludeGlobs.map((p) => `:(exclude,glob)${p}`)];
      return this.git(worktree, args, 60_000);
    });
  }

  async show(cwd: string, rev: string, file: string): Promise<string> {
    const r = await run(this.bin, ['show', `${rev}:${file}`], { cwd, env: this.env, timeoutMs: 20_000 });
    return r.code === 0 ? r.stdout : '';
  }

  /** Файл в коммите как есть, байтами (картинки и видео для диффа); null — нет такого файла. */
  showBuffer(cwd: string, rev: string, file: string): Promise<Buffer | null> {
    return new Promise((resolve) =>
      execFile(
        this.bin,
        ['show', `${rev}:${file}`],
        { cwd, env: this.env, encoding: 'buffer', maxBuffer: 64 * 1024 * 1024, timeout: 30_000 },
        (err, stdout) => resolve(err ? null : stdout),
      ),
    );
  }

  commitAll(worktree: string, message: string, exclude: string[] = []): Promise<string> {
    return serialized(worktree, () => this.commitUnsafe(worktree, message, exclude));
  }

  /** Всё, что войдёт в коммит, — в индекс; исключённое (run.json быстрой правки, файлы окружения) остаётся вне его. */
  private async stage(worktree: string, exclude: string[]) {
    // git ругается на :(exclude) для файлов из .gitignore — они и так не попадут в коммит, исключаем только остальные.
    const tracked: string[] = [];
    for (const e of exclude) {
      const ignored = await run(this.bin, ['check-ignore', '-q', '--', e], { cwd: worktree, env: this.env });
      if (ignored.code !== 0) tracked.push(e);
    }
    await this.git(worktree, ['add', '-A', '--', '.', ...tracked.map((e) => `:(exclude)${e}`)]);
    if (tracked.length) await run(this.bin, ['reset', '-q', '--', ...tracked], { cwd: worktree, env: this.env });
  }

  /**
   * Хук pre-commit проекта, если он есть: core.hooksPath (husky и т.п.) или hooks в общем каталоге git (у worktree он общий).
   * Неисполняемый файл git не запустит — его не считаем.
   */
  async preCommitHook(worktree: string): Promise<string | null> {
    const configured = (await run(this.bin, ['config', '--get', 'core.hooksPath'], { cwd: worktree, env: this.env })).stdout.trim();
    const dir = configured
      ? path.resolve(await this.topLevel(worktree), configured.replace(/^~(?=$|[\\/])/, os.homedir()))
      : path.resolve(worktree, (await this.git(worktree, ['rev-parse', '--git-common-dir'])).trim(), 'hooks');
    const hook = path.join(dir, 'pre-commit');
    try {
      const st = fs.statSync(hook);
      if (!st.isFile()) return null;
      if (process.platform !== 'win32' && !(st.mode & 0o111)) return null;
      return hook;
    } catch {
      return null;
    }
  }

  /**
   * Индекс будущего коммита во временном файле: хуки (lint-staged и т.п.) смотрят на «застейдженное», а настоящий индекс
   * worktree не трогаем. Возвращает окружение с GIT_INDEX_FILE и функцию уборки.
   */
  async stagedIndex(worktree: string, exclude: string[]): Promise<{ env: NodeJS.ProcessEnv; cleanup: () => void }> {
    const real = path.resolve(worktree, (await this.git(worktree, ['rev-parse', '--git-path', 'index'])).trim());
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'purpleflow-index-'));
    const file = path.join(dir, 'index');
    if (fs.existsSync(real)) fs.copyFileSync(real, file);
    const env = { ...this.env, GIT_INDEX_FILE: file };
    const cleanup = () => fs.rmSync(dir, { recursive: true, force: true });
    try {
      await new Git(this.bin, env).stage(worktree, exclude);
    } catch (e) {
      cleanup();
      throw e;
    }
    return { env, cleanup };
  }

  private async commitUnsafe(worktree: string, message: string, exclude: string[]): Promise<string> {
    await this.stage(worktree, exclude);
    // Смотрим на индекс, а не на status: исключённые файлы (run.json быстрой правки) остаются неотслеживаемыми.
    const staged = await this.git(worktree, ['diff', '--cached', '--name-only']);
    if (!staged.trim()) return this.head(worktree);
    // Своё имя автора только если в репозитории не настроено — глобальный конфиг не трогаем.
    const identity = await this.identity(worktree);
    await this.git(worktree, [...identity, 'commit', '-m', message, '--no-verify']);
    return this.head(worktree);
  }

  /** Локальные ветки репозитория и та, что открыта в основной рабочей копии. */
  async branches(repo: string): Promise<{ branches: string[]; current: string | null }> {
    const out = await this.git(repo, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']);
    const cur = (await run(this.bin, ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repo, env: this.env })).stdout.trim();
    return {
      branches: out
        .split('\n')
        .map((x) => x.trim())
        .filter(Boolean),
      current: cur || null,
    };
  }

  /** Коммиты всех веток для графа: сверху новые, дети выше родителей. */
  async graphLog(repo: string, limit: number): Promise<{ hash: string; parents: string[]; author: string; at: string; subject: string }[]> {
    const r = await run(
      this.bin,
      [
        'log',
        '--branches',
        '--remotes=origin',
        '--tags',
        'HEAD',
        '--topo-order',
        `-n${limit}`,
        '--format=%H%x1f%P%x1f%an%x1f%aI%x1f%s%x1e',
      ],
      { cwd: repo, env: this.env, timeoutMs: 30_000 },
    );
    // Пустой репозиторий (без коммитов) — git log падает, графа просто нет.
    if (r.code !== 0) return [];
    return r.stdout
      .split('\x1e')
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const [hash, parents, author, at, subject] = x.split('\x1f');
        return { hash, parents: parents ? parents.split(' ') : [], author, at, subject: subject ?? '' };
      });
  }

  /** Ветки (локальные и origin) и теги: имя, коммит, дата. */
  async refList(repo: string): Promise<{ ref: string; hash: string; at: string }[]> {
    const out = await this.git(repo, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%09%(objectname)%09%(*objectname)%09%(committerdate:iso-strict)',
      'refs/heads',
      'refs/remotes/origin',
      'refs/tags',
    ]);
    return out
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [ref, obj, peeled, at] = l.split('\t');
        // У аннотированного тега коммит — разыменованный объект.
        return { ref, hash: peeled || obj, at: at ?? '' };
      });
  }

  /** Сколько коммитов b впереди и позади a. */
  async aheadBehind(repo: string, a: string, b: string): Promise<{ ahead: number; behind: number } | null> {
    const r = await run(this.bin, ['rev-list', '--left-right', '--count', `${a}...${b}`], { cwd: repo, env: this.env, timeoutMs: 20_000 });
    if (r.code !== 0) return null;
    const [behind, ahead] = r.stdout.trim().split(/\s+/).map(Number);
    return { ahead, behind };
  }

  /** Коммит ветки или другой ссылки. */
  async revParse(repo: string, ref: string): Promise<string> {
    return (await this.git(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`])).trim();
  }

  /** Локальные ветки и ветки origin без локальной копии, свежие сверху. fetch — сначала обновить origin. */
  async allBranches(
    repo: string,
    fetch = false,
  ): Promise<{ branches: { name: string; remote: boolean; at: string }[]; current: string | null }> {
    if (fetch) await this.git(repo, ['fetch', '--prune', 'origin'], 120_000).catch(() => undefined);
    const out = await this.git(repo, [
      'for-each-ref',
      '--sort=-committerdate',
      '--format=%(refname)%09%(committerdate:iso-strict)',
      'refs/heads',
      'refs/remotes/origin',
    ]);
    const local = new Set<string>();
    const rows = out
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean)
      .map((l) => {
        const [ref, at] = l.split('\t');
        return { ref, at: at ?? '' };
      });
    const branches: { name: string; remote: boolean; at: string }[] = [];
    for (const r of rows)
      if (r.ref.startsWith('refs/heads/')) {
        const n = r.ref.slice(11);
        local.add(n);
        branches.push({ name: n, remote: false, at: r.at });
      }
    for (const r of rows) {
      if (!r.ref.startsWith('refs/remotes/origin/')) continue;
      const n = r.ref.slice(20);
      if (n === 'HEAD' || local.has(n)) continue;
      branches.push({ name: `origin/${n}`, remote: true, at: r.at });
    }
    const cur = (await run(this.bin, ['symbolic-ref', '--short', '-q', 'HEAD'], { cwd: repo, env: this.env })).stdout.trim();
    return { branches, current: cur || null };
  }

  /** Где сейчас открыта ветка (основная копия или другая worktree), если открыта. */
  private async checkedOutAt(repo: string, branch: string): Promise<string | null> {
    const out = await this.git(repo, ['worktree', 'list', '--porcelain']);
    let wt: string | null = null;
    for (const line of out.split('\n')) {
      if (line.startsWith('worktree ')) wt = line.slice(9);
      else if (line === `branch refs/heads/${branch}` && wt) return wt;
    }
    return null;
  }

  /**
   * Влить source в target с merge-коммитом.
   * Если target открыта в рабочей копии — только при чистом дереве; иначе — во временной worktree,
   * не трогая файлы пользователя. При конфликте слияние отменяется и ничего не меняется.
   */
  async merge(repo: string, source: string, target: string, message: string, tmpDir: string): Promise<string> {
    const at = await this.checkedOutAt(repo, target);
    let dir = at;
    let temp = false;
    if (at) {
      const dirty = (await this.git(at, ['status', '--porcelain', '--untracked-files=no'])).trim();
      if (dirty) {
        throw new Error(`В ${at} есть незакоммиченные изменения в ветке ${target}. Закоммитьте или спрячьте их (git stash) и повторите.`);
      }
    } else {
      dir = path.join(tmpDir, `merge-${Date.now()}`);
      await this.git(repo, ['worktree', 'add', dir, target], 60_000);
      temp = true;
    }
    try {
      const identity = await this.identity(dir!);
      const r = await run(this.bin, [...identity, 'merge', '--no-ff', '-m', message, source], {
        cwd: dir!,
        env: this.env,
        timeoutMs: 120_000,
      });
      if (r.code !== 0) {
        const conflicts = (await run(this.bin, ['diff', '--name-only', '--diff-filter=U'], { cwd: dir!, env: this.env })).stdout.trim();
        await run(this.bin, ['merge', '--abort'], { cwd: dir!, env: this.env });
        throw new Error(
          conflicts
            ? `Конфликт при слиянии в ${target}, слияние отменено. Файлы:\n${conflicts}`
            : `Слияние в ${target} не удалось: ${(r.stderr || r.stdout).trim().slice(-600)}`,
        );
      }
      return (await this.git(dir!, ['rev-parse', 'HEAD'])).trim();
    } finally {
      if (temp) await run(this.bin, ['worktree', 'remove', '--force', dir!], { cwd: repo, env: this.env, timeoutMs: 60_000 });
    }
  }
}
