import spawn from 'cross-spawn';
import { spawn as directSpawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import type { Writable } from 'node:stream';
import treeKill from 'tree-kill';
import { trace } from './trace.js';
import { OwnedProcessError, runWindowsOwned } from './windows-owner.js';
import type { OwnedLaunch } from './windows-receipts.js';
import { projectOwnerDiagnostic, type OwnerDiagnostic } from './owner-diagnostic.js';

export interface RunOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** Текст в stdin; без него stdin закрывается сразу. */
  input?: string;
  /**
   * Диалог по stdin (JSON-RPC): stdin остаётся открытым, закрывает его сам вызывающий. Сильнее input.
   * pauseIdle — пока процесс ждёт ответа человека, его молчание не считается зависанием.
   */
  onStdin?: (stdin: Writable, ctl: { pauseIdle: (paused: boolean) => void }) => void;
  /** Запуск строки через системный шелл (команда тестов). */
  shell?: boolean;
  timeoutMs?: number;
  /** Остановить, если процесс столько молчит (ни stdout, ни stderr) — признак зависания. */
  idleTimeoutMs?: number;
  onStdoutLine?: (line: string) => void;
  onStderr?: (chunk: string) => void;
  onStdout?: (chunk: string) => void;
  /** Группа для массовой остановки (обычно id прогона). */
  group?: string;
  /** Сервер: шелл мог выйти, оставив приложение в фоне, — пока оно держит вывод, процесс считается живым. */
  waitForOutput?: boolean;
  /** Максимум байт отдельно на stdin, stdout и stderr; включает строгую UTF-8 декодировку. */
  maxBytes?: number;
  /** Explicitly opt adapter calls into the Windows Job Object owner. */
  mode?: 'adapter';
  owned?: OwnedLaunch;
}

export interface RunResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  /** Остановлен по idleTimeoutMs — молчал слишком долго. */
  idle?: boolean;
  killed: boolean;
  durationMs: number;
  spawnError?: string;
  limitExceeded?: 'stdin' | 'stdout' | 'stderr';
  encodingError?: boolean;
  callbackError?: boolean;
  localStop?: 'verified' | 'unverified';
  stopReason?: 'TIMEOUT' | 'LIMIT' | 'STOP' | 'EOF' | 'CONTROL_ERROR';
  ownerDiagnostic?: OwnerDiagnostic;
}

const MAX_BUFFER = 4 * 1024 * 1024;
/** Процесс вышел, а его фоновый потомок держит stdout: столько ждём вывод, потом перестаём. */
const OUTPUT_GRACE_MS = 3000;
const STOP_GRACE_MS = 3000;

// Надзиратель остаётся в группе после выхода шелла сервера. Через отдельный канал он сигналит
// своей группе, поэтому остановка не зависит от PID вышедшего шелла. EOF также гасит группу
// при аварийном закрытии PurpleFlow. Сам сервер не наследует канал и видит обычные stdin/out/err.
const SERVER_WRAPPER = `
(
  trap '' TERM
  while IFS= read -r signal; do
    if [ "$signal" = TERM ]; then kill -s TERM 0; fi
  done
  kill -s KILL 0
) <&3 3<&- >/dev/null 2>&1 &
exec 3<&-
exec /bin/sh -c "$1"
`;

export interface PidTracker {
  add(group: string, pid: number): void;
  remove(group: string, pid: number): void;
}
let tracker: PidTracker | null = null;
/** PID-ы процессов прогона сохраняются на диск: после аварийного выхода их можно добить при восстановлении. */
export function setPidTracker(t: PidTracker | null) {
  tracker = t;
}

/** Вывод ps -o etime= ([[дд-]чч:]мм:сс) в секунды; null — не разобрали. */
export function parseEtime(s: string): number | null {
  const m = s.trim().match(/^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/);
  return m ? Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]) : null;
}

/** Процесс начался уже после того, как PID был записан: номер достался кому-то другому. */
async function startedAfter(pid: number, recordedAt: number): Promise<boolean> {
  if (process.platform === 'win32') return false;
  // Время — до запуска ps: на загруженной машине он отвечает секундами, и «сейчас» после него сдвинуло бы начало процесса
  // позже записи — свой процесс выглядел бы чужим и пережил бы восстановление.
  const now = Date.now();
  const r = await run('ps', ['-o', 'etime=', '-p', String(pid)], { cwd: process.cwd(), env: process.env, timeoutMs: 5000 });
  const age = parseEtime(r.stdout);
  // Запас в пару секунд: и секунды ps, и время файла округлены.
  return age != null && now - age * 1000 > recordedAt + 2000;
}

/**
 * Убить дерево по PID из прошлого запуска приложения (если процесс ещё жив).
 * recordedAt — когда PID записан: за время простоя и после перезагрузки номер мог перейти к чужому процессу.
 */
export async function killPid(pid: number, recordedAt?: number): Promise<void> {
  if (process.platform === 'win32') {
    trace('proc: Windows PID остановка пропущена без доказательства принадлежности инстанции', { pid, recordedAt });
    return;
  }
  try {
    process.kill(pid, 0);
  } catch {
    return;
  }
  if (recordedAt != null && (await startedAfter(pid, recordedAt))) return;
  await new Promise<void>((resolve) => treeKill(pid, 'SIGKILL', () => resolve()));
}

/** Все живые дочерние процессы по группам — чтобы «Стоп» убивал деревья целиком. */
const live = new Map<string, Set<ChildProcess>>();
const killedByUs = new WeakSet<ChildProcess>();
const ownedGroupStopRequested = new WeakSet<ChildProcess>();
const serverControls = new WeakMap<ChildProcess, Writable>();
const ownedAbort = new WeakMap<ChildProcess, AbortController>();
const ownedCompletion = new WeakMap<ChildProcess, Promise<unknown>>();

function closeOutput(child: ChildProcess) {
  child.stdout?.destroy();
  child.stderr?.destroy();
}

function killTree(child: ChildProcess): Promise<void> {
  const abort = ownedAbort.get(child);
  if (abort) {
    ownedGroupStopRequested.add(child);
    abort.abort();
    return (ownedCompletion.get(child) ?? Promise.resolve()).then(
      () => undefined,
      () => undefined,
    );
  }
  return new Promise((resolve) => {
    const pid = child.pid;
    if (pid == null) return resolve();
    killedByUs.add(child);
    const control = serverControls.get(child);
    if (control) {
      // Шелл мог выйти, но группа ещё существует. Ждём закрытия потоков, а не выхода шелла.
      const onClose = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        child.off('close', onClose);
        if (!control.writableEnded) control.end();
        closeOutput(child);
        resolve();
      }, STOP_GRACE_MS);
      child.once('close', onClose);
      if (!control.writableEnded) control.write('TERM\n');
      return;
    }
    // Вне отдельной группы можно закончить ожидание вывода, даже если потомок держит потоки.
    if (child.exitCode !== null || child.signalCode !== null) {
      closeOutput(child);
      return resolve();
    }
    treeKill(pid, 'SIGTERM', () => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve();
      // Если за 3 секунды не умер — добиваем.
      const t = setTimeout(() => {
        if (child.exitCode === null) treeKill(pid, 'SIGKILL', () => resolve());
        else resolve();
      }, STOP_GRACE_MS);
      child.once('exit', () => {
        clearTimeout(t);
        resolve();
      });
    });
  });
}

export async function killGroup(group: string): Promise<void> {
  const set = live.get(group);
  if (!set) return;
  await Promise.all([...set].map(killTree));
  // Пока ждали, в группе мог появиться новый процесс — он должен оставаться видимым для следующего «Стоп».
  if (!set.size) live.delete(group);
}

export async function killAll(): Promise<void> {
  await Promise.all([...live.keys()].map(killGroup));
}

function append(buf: string, chunk: string): string {
  const next = buf + chunk;
  return next.length > MAX_BUFFER ? next.slice(next.length - MAX_BUFFER) : next;
}

export function run(cmd: string, args: string[], opts: RunOptions): Promise<RunResult> {
  const started = Date.now();
  if (opts.owned && opts.mode !== 'adapter')
    return Promise.resolve({
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      killed: false,
      durationMs: 0,
      spawnError: 'owned launch requires adapter mode',
    });
  if (process.platform === 'win32' && opts.mode === 'adapter') {
    const maxBytes = opts.maxBytes;
    if (
      !opts.owned ||
      typeof maxBytes !== 'number' ||
      !Number.isSafeInteger(maxBytes) ||
      maxBytes < 1 ||
      maxBytes > 1024 * 1024 ||
      opts.shell ||
      opts.onStdin
    )
      return Promise.resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 0,
        spawnError: 'OWNER_UNAVAILABLE',
      });
    if (Buffer.byteLength(opts.input ?? '', 'utf8') > maxBytes)
      return Promise.resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 0,
        limitExceeded: 'stdin',
      });
    const controller = new AbortController();
    let helper: ChildProcess | undefined;
    const decoders = {
      stdout: new TextDecoder('utf-8', { fatal: true }),
      stderr: new TextDecoder('utf-8', { fatal: true }),
    };
    let stdoutText = '';
    let stderrText = '';
    let encodingError = false;
    let callbackError = false;
    let stdoutLinePending = '';
    const invokeCallback = (callback: ((text: string) => unknown) | undefined, text: string) => {
      if (!callback) return;
      let value: unknown;
      try {
        value = callback(text);
      } catch {
        callbackError = true;
        throw new Error('OWNER_CALLBACK_FAILED');
      }
      const thenable = (() => {
        try {
          return (
            value !== null &&
            (typeof value === 'object' || typeof value === 'function') &&
            typeof (value as { then?: unknown }).then === 'function'
          );
        } catch {
          return true;
        }
      })();
      if (thenable) {
        try {
          void Promise.resolve(value).catch(() => undefined);
        } catch {
          // Promise assimilation itself is allowed to reject; never expose its value.
        }
        callbackError = true;
        throw new Error('OWNER_CALLBACK_FAILED');
      }
    };
    const decode = (channel: 'stdout' | 'stderr', bytes: Buffer) => {
      if (encodingError || callbackError) return;
      let chunk: string;
      try {
        chunk = decoders[channel].decode(bytes, { stream: true });
      } catch {
        encodingError = true;
        controller.abort();
        return;
      }
      if (!chunk) return;
      if (channel === 'stdout') {
        invokeCallback(opts.onStdout, chunk);
        stdoutLinePending = append(stdoutLinePending, chunk);
        let newline = stdoutLinePending.indexOf('\n');
        while (newline >= 0) {
          let line = stdoutLinePending.slice(0, newline);
          stdoutLinePending = stdoutLinePending.slice(newline + 1);
          if (line.endsWith('\r')) line = line.slice(0, -1);
          if (line) invokeCallback(opts.onStdoutLine, line);
          newline = stdoutLinePending.indexOf('\n');
        }
        stdoutText = append(stdoutText, chunk);
      } else {
        invokeCallback(opts.onStderr, chunk);
        stderrText = append(stderrText, chunk);
      }
    };
    const result = runWindowsOwned({
      executable: cmd,
      cwd: opts.cwd,
      argv: args,
      env: opts.env,
      input: opts.input,
      timeoutMs: opts.timeoutMs ?? 60_000,
      maxBytes,
      owned: opts.owned,
      signal: controller.signal,
      onStdout: (b) => decode('stdout', b),
      onStderr: (b) => decode('stderr', b),
      onHelper: (child) => {
        helper = child;
        const group = opts.group ?? '_default';
        if (!live.has(group)) live.set(group, new Set());
        live.get(group)!.add(child);
        ownedAbort.set(child, controller);
      },
    });
    if (helper) ownedCompletion.set(helper, result);
    return result.then(
      (r) => {
        const group = opts.group ?? '_default';
        const set = live.get(group);
        if (helper) set?.delete(helper);
        if (set && !set.size) live.delete(group);
        if (!encodingError && !callbackError && !r.callbackError && r.stopReason === undefined) {
          for (const channel of ['stdout', 'stderr'] as const) {
            if (callbackError) break;
            let tail: string;
            try {
              tail = decoders[channel].decode();
            } catch {
              encodingError = true;
              continue;
            }
            if (!tail) continue;
            try {
              if (channel === 'stdout') {
                invokeCallback(opts.onStdout, tail);
                stdoutLinePending = append(stdoutLinePending, tail);
                let newline = stdoutLinePending.indexOf('\n');
                while (newline >= 0) {
                  let line = stdoutLinePending.slice(0, newline);
                  stdoutLinePending = stdoutLinePending.slice(newline + 1);
                  if (line.endsWith('\r')) line = line.slice(0, -1);
                  if (line) invokeCallback(opts.onStdoutLine, line);
                  newline = stdoutLinePending.indexOf('\n');
                }
                if (stdoutLinePending && opts.onStdoutLine) {
                  invokeCallback(opts.onStdoutLine, stdoutLinePending);
                  stdoutLinePending = '';
                }
                stdoutText = append(stdoutText, tail);
              } else {
                invokeCallback(opts.onStderr, tail);
                stderrText = append(stderrText, tail);
              }
            } catch {
              callbackError = true;
              break;
            }
          }
          if (stdoutLinePending && opts.onStdoutLine) {
            try {
              invokeCallback(opts.onStdoutLine, stdoutLinePending);
              stdoutLinePending = '';
            } catch {
              callbackError = true;
            }
          }
        }
        return {
          code: r.code,
          signal: null,
          stdout: stdoutText,
          stderr: stderrText,
          timedOut: r.stopReason === 'TIMEOUT',
          killed: !!helper && ownedGroupStopRequested.has(helper) && r.stopReason === 'STOP' && r.localStop === 'verified',
          durationMs: Date.now() - started,
          ...(r.errorCode ? { spawnError: r.errorCode } : callbackError || r.callbackError ? { spawnError: 'OWNER_CALLBACK_FAILED' } : {}),
          ...(r.stopReason === 'LIMIT' && r.limitStream ? { limitExceeded: r.limitStream } : {}),
          ...(r.localStop ? { localStop: r.localStop } : {}),
          ...(r.stopReason ? { stopReason: r.stopReason } : {}),
          ...(projectOwnerDiagnostic(r.ownerDiagnostic) ? { ownerDiagnostic: projectOwnerDiagnostic(r.ownerDiagnostic) } : {}),
          ...(encodingError ? { encodingError: true } : {}),
          ...(callbackError || r.callbackError ? { callbackError: true } : {}),
        };
      },
      (error) => {
        if (helper) {
          const group = opts.group ?? '_default';
          const set = live.get(group);
          set?.delete(helper);
          if (set && !set.size) live.delete(group);
        }
        const failure = error instanceof OwnedProcessError ? error : undefined;
        return {
          code: null,
          signal: null,
          stdout: '',
          stderr: '',
          timedOut: false,
          killed: killedByUs.has(helper!),
          durationMs: Date.now() - started,
          spawnError: failure?.code ?? 'OWNER_FAILED',
          ...(projectOwnerDiagnostic(failure?.ownerDiagnostic)
            ? { ownerDiagnostic: projectOwnerDiagnostic(failure?.ownerDiagnostic) }
            : {}),
          ...(failure?.code === 'OWNER_ABORTED' ? { localStop: 'verified' as const } : { localStop: 'unverified' as const }),
          ...(callbackError || failure?.callbackError ? { callbackError: true } : {}),
          ...(encodingError ? { encodingError: true } : {}),
        };
      },
    );
  }
  const inputBytes = opts.input == null ? 0 : Buffer.byteLength(opts.input, 'utf8');
  if (opts.maxBytes != null && (!Number.isSafeInteger(opts.maxBytes) || opts.maxBytes < 0 || inputBytes > opts.maxBytes))
    return Promise.resolve({
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      killed: false,
      durationMs: 0,
      limitExceeded: 'stdin',
    });
  if (opts.maxBytes != null && opts.shell)
    return Promise.resolve({
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      killed: false,
      durationMs: 0,
      spawnError: 'shell is disabled for bounded processes',
    });
  if (opts.maxBytes != null && opts.onStdin)
    return Promise.resolve({
      code: null,
      signal: null,
      stdout: '',
      stderr: '',
      timedOut: false,
      killed: false,
      durationMs: 0,
      spawnError: 'streaming stdin is disabled for bounded processes',
    });
  return new Promise((resolve) => {
    let child: ChildProcess;
    const superviseServer = process.platform !== 'win32' && opts.shell && opts.waitForOutput;
    const spawnOptions = { cwd: opts.cwd, env: opts.env, windowsHide: true };
    try {
      if (superviseServer) {
        child = spawn('/bin/sh', ['-c', SERVER_WRAPPER, 'purpleflow-server', cmd], {
          ...spawnOptions,
          detached: true,
          stdio: ['pipe', 'pipe', 'pipe', 'pipe'],
        });
      } else if (opts.maxBytes != null) {
        // Bounded adapter calls must never pass through cross-spawn or a shell wrapper.
        child = directSpawn(cmd, args, { ...spawnOptions, shell: false });
      } else {
        child = opts.shell ? spawn(cmd, { ...spawnOptions, shell: true }) : spawn(cmd, args, spawnOptions);
      }
    } catch (e) {
      resolve({
        code: null,
        signal: null,
        stdout: '',
        stderr: '',
        timedOut: false,
        killed: false,
        durationMs: 0,
        spawnError: (e as Error).message,
      });
      return;
    }

    const group = opts.group ?? '_default';
    if (!live.has(group)) live.set(group, new Set());
    live.get(group)!.add(child);
    const pid = child.pid;
    const control = superviseServer ? (child.stdio[3] as Writable | null) : null;
    if (control) {
      serverControls.set(child, control);
      control.on('error', (e) => trace('proc: канал остановки сервера', e));
      const release = () => {
        // При перенаправленном выводе потомки могут остаться и после закрытия обоих потоков.
        // Закрываем канал только после выхода команды, чтобы не гасить ещё работающий сервер.
        if (
          (child.exitCode !== null || child.signalCode !== null) &&
          child.stdout?.destroyed &&
          child.stderr?.destroyed &&
          !control.writableEnded
        )
          control.end();
      };
      child.once('exit', release);
      child.stdout?.once('close', release);
      child.stderr?.once('close', release);
    }
    // Учёт PID — страховка; сбой записи не должен оставить запущенный процесс без присмотра.
    const track = (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        trace('proc: учёт PID', e);
      }
    };
    if (pid != null) track(() => tracker?.add(group, pid));

    let stdout = '';
    let stderr = '';
    let pending = '';
    let timedOut = false;
    let idle = false;
    let spawnError: string | undefined;
    let limitExceeded: 'stdin' | 'stdout' | 'stderr' | undefined;
    let encodingError = false;
    let callbackError = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutDecoder = opts.maxBytes != null ? new TextDecoder('utf-8', { fatal: true }) : null;
    const stderrDecoder = opts.maxBytes != null ? new TextDecoder('utf-8', { fatal: true }) : null;
    let idleTimer: NodeJS.Timeout | null = null;
    let idlePaused = 0;
    const touch = () => {
      if (!opts.idleTimeoutMs) return;
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = null;
      if (idlePaused > 0) return;
      idleTimer = setTimeout(() => {
        timedOut = true;
        idle = true;
        void killTree(child);
      }, opts.idleTimeoutMs);
    };
    touch();

    if (opts.maxBytes == null) {
      child.stdout?.setEncoding('utf8');
      child.stderr?.setEncoding('utf8');
    }
    child.stdout?.on('data', (data: Buffer | string) => {
      let chunk: string;
      if (opts.maxBytes != null) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        stdoutBytes += bytes.byteLength;
        if (stdoutBytes > opts.maxBytes) {
          limitExceeded = 'stdout';
          void killTree(child);
          return;
        }
        try {
          chunk = stdoutDecoder!.decode(bytes, { stream: true });
        } catch {
          encodingError = true;
          void killTree(child);
          return;
        }
      } else chunk = String(data);
      stdout = append(stdout, chunk);
      touch();
      try {
        opts.onStdout?.(chunk);
        if (opts.onStdoutLine) {
          pending += chunk;
          let idx: number;
          while ((idx = pending.indexOf('\n')) >= 0) {
            const line = pending.slice(0, idx).replace(/\r$/, '');
            pending = pending.slice(idx + 1);
            if (line) opts.onStdoutLine(line);
          }
        }
      } catch {
        callbackError = true;
        void killTree(child);
      }
    });
    child.stderr?.on('data', (data: Buffer | string) => {
      let chunk: string;
      if (opts.maxBytes != null) {
        const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
        stderrBytes += bytes.byteLength;
        if (stderrBytes > opts.maxBytes) {
          limitExceeded = 'stderr';
          void killTree(child);
          return;
        }
        try {
          chunk = stderrDecoder!.decode(bytes, { stream: true });
        } catch {
          encodingError = true;
          void killTree(child);
          return;
        }
      } else chunk = String(data);
      stderr = append(stderr, chunk);
      touch();
      try {
        opts.onStderr?.(chunk);
      } catch {
        callbackError = true;
        void killTree(child);
      }
    });

    child.stdin?.on('error', () => {
      /* процесс мог закрыть stdin раньше */
    });
    const pauseIdle = (paused: boolean) => {
      idlePaused = Math.max(0, idlePaused + (paused ? 1 : -1));
      touch();
    };
    if (opts.onStdin && child.stdin) opts.onStdin(child.stdin, { pauseIdle });
    else if (opts.input != null) child.stdin?.end(opts.input);
    else child.stdin?.end();

    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          void killTree(child);
        }, opts.timeoutMs)
      : null;

    child.on('error', (err) => {
      spawnError = err.message;
    });

    let graceTimer: NodeJS.Timeout | null = null;
    child.on('exit', () => {
      if (!opts.waitForOutput) graceTimer = setTimeout(() => closeOutput(child), OUTPUT_GRACE_MS);
    });

    child.on('close', (code, signal) => {
      if (opts.maxBytes != null) {
        try {
          stdoutDecoder!.decode();
          stderrDecoder!.decode();
        } catch {
          encodingError = true;
        }
      }
      if (timer) clearTimeout(timer);
      if (idleTimer) clearTimeout(idleTimer);
      if (graceTimer) clearTimeout(graceTimer);
      const set = live.get(group);
      set?.delete(child);
      if (set && !set.size) live.delete(group);
      if (pid != null) track(() => tracker?.remove(group, pid));
      if (pending && opts.onStdoutLine) {
        try {
          opts.onStdoutLine(pending);
        } catch {
          callbackError = true;
        }
      }
      resolve({
        code,
        signal,
        stdout,
        stderr,
        timedOut,
        idle: idle || undefined,
        killed: killedByUs.has(child) && !timedOut,
        durationMs: Date.now() - started,
        spawnError,
        limitExceeded,
        encodingError: encodingError || undefined,
        callbackError: callbackError || undefined,
      });
    });
  });
}

/** Короткая команда без потокового вывода; бросает ошибку при ненулевом коде. */
export async function exec(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, timeoutMs = 60_000): Promise<string> {
  const r = await run(cmd, args, { cwd, env, timeoutMs });
  if (r.spawnError) throw new Error(`${cmd}: ${r.spawnError}`);
  if (r.code !== 0) {
    throw new Error(`${cmd} ${args.join(' ')} → код ${r.code}${r.timedOut ? ' (таймаут)' : ''}\n${(r.stderr || r.stdout).trim()}`);
  }
  return r.stdout;
}

export function liveCount(group?: string): number {
  if (group) return live.get(group)?.size ?? 0;
  let n = 0;
  for (const s of live.values()) n += s.size;
  return n;
}
