import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import { resolve, win32 } from 'node:path';
import { fileURLToPath } from 'node:url';
import { performance } from 'node:perf_hooks';
import { ownerBinaryMatches, type OwnedLaunch } from './windows-receipts.js';
import { ownerOsCode, projectOwnerDiagnostic, type OwnerDiagnostic } from './owner-diagnostic.js';

const READY = 4;
const STDOUT = 5;
const STDERR = 6;
const DONE = 7;
const MAX_FRAME = 1024 * 1024;
const MAX_DONE = 4096;
const MAX_OUTPUT_CHUNK = 65536;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const READY_TIMEOUT_MS = 5000;
const ADMISSION_TIMEOUT_MS = 5000;
const CLEANUP_TIMEOUT_MS = 5000;
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SAFE_HELPER_ERRORS = new Set([
  'OWNER_INTERNAL',
  'CREATE_JOB_FAILED',
  'SET_JOB_LIMITS_FAILED',
  'FRAME_TOO_LARGE',
  'BAD_STOP_FRAME',
  'CONTROL_EOF',
  'START_REQUIRED',
  'BAD_START',
  'BAD_EXECUTABLE',
  'BAD_CWD',
  'BAD_ARGV',
  'BAD_LIMITS',
  'BAD_ENV',
  'CREATE_PIPE_FAILED',
  'PIPE_NONINHERIT_FAILED',
  'ATTR_SIZE_QUERY_FAILED',
  'ATTR_LIST_INIT_FAILED',
  'JOB_LIST_ATTRIBUTE_FAILED',
  'HANDLE_LIST_ATTRIBUTE_FAILED',
  'CREATE_PROCESS_FAILED',
  'VERIFY_JOB_FAILED',
  'PROCESS_NOT_IN_JOB',
  'RESUME_FAILED',
  'WAIT_PROCESS_FAILED',
  'PROCESS_EXIT_UNVERIFIED',
  'GET_EXIT_CODE_FAILED',
  'OUTPUT_DRAIN_TIMEOUT',
  'JOB_NOT_EMPTY',
  'TERMINATE_JOB_FAILED',
  'QUERY_JOB_FAILED',
  'INPUT_REQUIRED',
  'BAD_CONTROL_FRAME',
  'CONTROL_ERROR',
  'BAD_RECEIPT_ARGS',
  'RECEIPT_FAILED',
]);
const STOP_REASONS = new Set(['TIMEOUT', 'LIMIT', 'STOP', 'EOF', 'CONTROL_ERROR']);

export class OwnedProcessError extends Error {
  readonly code: string;
  readonly callbackError: boolean;
  readonly ownerDiagnostic?: OwnerDiagnostic;

  constructor(code: string, callbackError = false, ownerDiagnostic?: OwnerDiagnostic) {
    super(code);
    this.code = code;
    this.callbackError = callbackError;
    this.ownerDiagnostic = projectOwnerDiagnostic(ownerDiagnostic);
  }
}

type DoneResult = Omit<OwnedProcessResult, 'stdout' | 'stderr'>;

function parseStrictJson(bytes: Buffer): unknown {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  let index = 0;
  const whitespace = () => {
    while (text[index] === ' ' || text[index] === '\t' || text[index] === '\r' || text[index] === '\n') index++;
  };
  const fail = (): never => {
    throw ownerFailure('OWNER_BAD_JSON');
  };
  const stringToken = (): string => {
    const start = index;
    if (text[index++] !== '"') return fail();
    while (index < text.length) {
      const code = text.charCodeAt(index++);
      if (code === 34) return JSON.parse(text.slice(start, index)) as string;
      if (code < 0x20) return fail();
      if (code === 92) {
        if (index >= text.length) return fail();
        if (text[index++] === 'u') {
          for (let i = 0; i < 4; i++) {
            if (!/[0-9a-f]/i.test(text[index++] ?? '')) return fail();
          }
        }
      }
    }
    return fail();
  };
  const value = (): void => {
    whitespace();
    const current = text[index];
    if (current === '{') {
      index++;
      whitespace();
      const keys = new Set<string>();
      if (text[index] === '}') {
        index++;
        return;
      }
      while (true) {
        whitespace();
        if (text[index] !== '"') fail();
        const key = stringToken();
        if (keys.has(key)) fail();
        keys.add(key);
        whitespace();
        if (text[index++] !== ':') fail();
        value();
        whitespace();
        if (text[index] === '}') {
          index++;
          return;
        }
        if (text[index++] !== ',') fail();
      }
    }
    if (current === '[') {
      index++;
      whitespace();
      if (text[index] === ']') {
        index++;
        return;
      }
      while (true) {
        value();
        whitespace();
        if (text[index] === ']') {
          index++;
          return;
        }
        if (text[index++] !== ',') fail();
      }
    }
    if (current === '"') {
      stringToken();
      return;
    }
    for (const literal of ['true', 'false', 'null']) {
      if (text.startsWith(literal, index)) {
        index += literal.length;
        return;
      }
    }
    if (current === '-' || (current !== undefined && current >= '0' && current <= '9')) {
      const rest = text.slice(index);
      const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/.exec(rest);
      if (!match) fail();
      index += match![0].length;
      return;
    }
    fail();
  };
  value();
  whitespace();
  if (index !== text.length) fail();
  return JSON.parse(text) as unknown;
}

function int32(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= -0x80000000 && value <= 0x7fffffff;
}

function fullyQualifiedWindowsPath(value: unknown): value is string {
  return typeof value === 'string' && !value.includes('\0') && /^[A-Za-z]:[\\/]/.test(value) && win32.isAbsolute(value);
}

function ownerFailure(code: string, callbackError = false): OwnedProcessError {
  return new OwnedProcessError(code, callbackError);
}

function verifyOwnedTarget(target: OwnedLaunch['target'], cwd: string): void {
  const { root: receiptRoot, ref } = target;
  const isId = (value: string) =>
    /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value) &&
    value !== '00000000-0000-0000-0000-000000000000';
  if (!fullyQualifiedWindowsPath(receiptRoot) || !isId(ref.profileId) || !isId(ref.attemptId) || !isId(ref.ownerId))
    throw ownerFailure('OWNER_BAD_OPTIONS');
  const isWithin = (base: string, candidate: string) => {
    const relative = win32.relative(base, candidate);
    return relative === '' || (!win32.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${win32.sep}`));
  };
  if (isWithin(cwd, receiptRoot) || isWithin(root, receiptRoot)) throw ownerFailure('OWNER_BAD_OPTIONS');
  let ancestor = win32.resolve(receiptRoot);
  while (true) {
    try {
      fs.lstatSync(win32.join(ancestor, '.git'));
      throw ownerFailure('OWNER_BAD_OPTIONS');
    } catch (error) {
      if (error instanceof OwnedProcessError) throw error;
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw ownerFailure('OWNER_BAD_OPTIONS');
    }
    const parent = win32.dirname(ancestor);
    if (parent === ancestor) break;
    ancestor = parent;
  }
  try {
    const stat = fs.lstatSync(receiptRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink() || fs.realpathSync.native(receiptRoot) !== receiptRoot)
      throw ownerFailure('OWNER_BAD_OPTIONS');
    fs.lstatSync(resolve(receiptRoot, `${ref.attemptId}.json`));
    throw ownerFailure('OWNER_UNAVAILABLE');
  } catch (error) {
    if (error instanceof OwnedProcessError) throw error;
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw ownerFailure('OWNER_BAD_OPTIONS');
  }
}

export interface OwnedProcessOptions {
  executable: string;
  cwd: string;
  argv: string[];
  env?: NodeJS.ProcessEnv;
  input?: string | Uint8Array;
  timeoutMs: number;
  maxBytes?: number;
  signal?: AbortSignal;
  helperPath?: string;
  owned?: OwnedLaunch;
  onHelper?: (child: ChildProcess) => void;
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
}

export interface OwnedProcessResult {
  requestId: string;
  code: number | null;
  exitCode: number | null;
  localStop: 'verified' | 'unverified';
  stopReason?: 'TIMEOUT' | 'LIMIT' | 'STOP' | 'EOF' | 'CONTROL_ERROR';
  limitStream?: 'stdout' | 'stderr';
  stdout: Buffer;
  stderr: Buffer;
  errorCode?: string;
  callbackError?: boolean;
  ownerDiagnostic?: OwnerDiagnostic;
}

class ByteReader {
  private readonly iterator: AsyncIterator<Buffer>;
  private chunks: Buffer[] = [];
  private length = 0;
  private ended = false;

  constructor(stream: NodeJS.ReadableStream) {
    this.iterator = (async function* () {
      for await (const chunk of stream) yield Buffer.from(chunk as Buffer);
    })()[Symbol.asyncIterator]();
  }

  async read(size: number): Promise<Buffer | null> {
    while (this.length < size && !this.ended) {
      const next = await this.iterator.next();
      if (next.done) this.ended = true;
      else if (next.value.length) {
        this.chunks.push(next.value);
        this.length += next.value.length;
      }
    }
    if (this.length < size) return null;
    const result = Buffer.allocUnsafe(size);
    let written = 0;
    while (written < size) {
      const first = this.chunks[0]!;
      const take = Math.min(first.length, size - written);
      first.copy(result, written, 0, take);
      written += take;
      this.length -= take;
      if (take === first.length) this.chunks.shift();
      else this.chunks[0] = first.subarray(take);
    }
    return result;
  }
}

function frame(kind: number, payload: Uint8Array = Buffer.alloc(0)): Buffer {
  if (payload.byteLength > MAX_FRAME) throw ownerFailure('OWNER_FRAME_TOO_LARGE');
  const result = Buffer.allocUnsafe(5 + payload.byteLength);
  result[0] = kind;
  result.writeUInt32LE(payload.byteLength, 1);
  Buffer.from(payload).copy(result, 5);
  return result;
}

async function writeFrame(child: ChildProcess, bytes: Buffer): Promise<void> {
  const input = child.stdin;
  if (!input || input.destroyed) throw ownerFailure('OWNER_CONTROL_CLOSED');
  if (!input.write(bytes))
    await new Promise<void>((resolveWrite, reject) => {
      input.once('drain', resolveWrite);
      input.once('error', reject);
    });
}

async function readWithin(reader: ByteReader, size: number, timeoutMs: number, onTimeout: () => void): Promise<Buffer | null> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<null>((resolveTimeout) => {
    timer = setTimeout(() => {
      onTimeout();
      resolveTimeout(null);
    }, timeoutMs);
  });
  try {
    return await Promise.race([reader.read(size), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function settleWithin<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => void,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<{ timedOut: true }>((resolveTimeout) => {
    timer = setTimeout(() => {
      onTimeout();
      resolveTimeout({ timedOut: true });
    }, timeoutMs);
  });
  try {
    return await Promise.race([promise.then((value) => ({ timedOut: false as const, value })), timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function safeEnv(env: NodeJS.ProcessEnv = process.env, adapterMode = false): Record<string, string> {
  const allowed = [
    'SystemRoot',
    'TEMP',
    'TMP',
    'PYTHONUTF8',
    'PYTHONDONTWRITEBYTECODE',
    ...(adapterMode ? ['PATH', 'PYTHONPATH', 'PYTHONHOME'] : []),
  ];
  const result: Record<string, string> = {};
  for (const key of allowed) {
    const value = env[key];
    if (value !== undefined) {
      if (typeof value !== 'string' || value.includes('\0')) throw ownerFailure('OWNER_BAD_OPTIONS');
      result[key] = value;
    }
  }
  if (adapterMode) for (const key of ['PATH', 'PYTHONPATH', 'PYTHONHOME']) result[key] ??= '';
  if (!result.SystemRoot) throw ownerFailure('OWNER_BAD_OPTIONS');
  return result;
}

function parseDone(bytes: Buffer, requestId: string, receiptMode: boolean): DoneResult {
  const parsed = parseStrictJson(bytes);
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) throw ownerFailure('OWNER_BAD_DONE_STATE');
  const done = parsed as Record<string, unknown>;
  const keys = new Set(['requestId', 'localStop', 'code', 'exitCode', 'stopReason', 'errorCode', 'limitStream']);
  const required = ['requestId', 'localStop', 'code', 'exitCode'];
  if (Object.keys(done).some((key) => !keys.has(key)) || required.some((key) => !Object.hasOwn(done, key)))
    throw ownerFailure('OWNER_BAD_DONE_STATE');
  if (done.requestId !== requestId || (done.localStop !== 'verified' && done.localStop !== 'unverified'))
    throw ownerFailure('OWNER_BAD_DONE_STATE');
  if (done.code !== null && !int32(done.code)) throw ownerFailure('OWNER_BAD_DONE_STATE');
  if (done.exitCode !== null && !int32(done.exitCode)) throw ownerFailure('OWNER_BAD_DONE_STATE');
  const stopReason = done.stopReason == null ? undefined : done.stopReason;
  if (stopReason !== undefined && (typeof stopReason !== 'string' || !STOP_REASONS.has(stopReason)))
    throw ownerFailure('OWNER_BAD_DONE_STATE');
  const errorCode = done.errorCode == null ? undefined : done.errorCode;
  if (errorCode !== undefined && (typeof errorCode !== 'string' || !SAFE_HELPER_ERRORS.has(errorCode)))
    throw ownerFailure('OWNER_BAD_DONE_STATE');
  const limitStream = done.limitStream;
  if (
    (!receiptMode && Object.hasOwn(done, 'limitStream')) ||
    (receiptMode && stopReason === 'LIMIT' && limitStream !== 'stdout' && limitStream !== 'stderr') ||
    (receiptMode && stopReason !== 'LIMIT' && Object.hasOwn(done, 'limitStream'))
  )
    throw ownerFailure('OWNER_BAD_DONE_STATE');

  if (errorCode === undefined) {
    if (done.localStop !== 'verified' || done.exitCode === null) throw ownerFailure('OWNER_BAD_DONE_STATE');
    if (stopReason === undefined) {
      if (done.code === null || done.code !== done.exitCode) throw ownerFailure('OWNER_BAD_DONE_STATE');
    } else if (done.code !== null) {
      throw ownerFailure('OWNER_BAD_DONE_STATE');
    }
  } else {
    if (done.code !== null) throw ownerFailure('OWNER_BAD_DONE_STATE');
    if (done.localStop === 'verified' && done.exitCode === null) throw ownerFailure('OWNER_BAD_DONE_STATE');
    if (done.localStop === 'unverified' && done.exitCode !== null) throw ownerFailure('OWNER_BAD_DONE_STATE');
  }

  return {
    requestId,
    code: done.code,
    exitCode: done.exitCode,
    localStop: done.localStop,
    ...(stopReason ? { stopReason } : {}),
    ...(limitStream === 'stdout' || limitStream === 'stderr' ? { limitStream } : {}),
    ...(errorCode ? { errorCode } : {}),
  } as DoneResult;
}

/**
 * Internal Windows-only process owner transport. The caller owns policy, validation, and callbacks.
 * The helper is deliberately a separate process so KILL_ON_JOB_CLOSE remains effective if this host dies.
 */
export async function runWindowsOwned(options: OwnedProcessOptions): Promise<OwnedProcessResult> {
  const diagnostic: OwnerDiagnostic = { version: 1, phase: 'options', startSent: false };
  try {
    const result = await runWindowsOwnedInternal(options, diagnostic);
    if (result.errorCode)
      diagnostic.failure =
        result.errorCode === 'OWNER_UNAVAILABLE' || result.errorCode === 'OWNER_BAD_OPTIONS' ? result.errorCode : 'OWNER_OTHER';
    return { ...result, ownerDiagnostic: projectOwnerDiagnostic(diagnostic) };
  } catch (error) {
    const failure = error instanceof OwnedProcessError ? error : new OwnedProcessError('OWNER_FAILED');
    if (!(error instanceof OwnedProcessError)) diagnostic.osCode ??= ownerOsCode(error);
    diagnostic.failure = failure.code === 'OWNER_UNAVAILABLE' || failure.code === 'OWNER_BAD_OPTIONS' ? failure.code : 'OWNER_OTHER';
    throw new OwnedProcessError(failure.code, failure.callbackError, projectOwnerDiagnostic(diagnostic));
  }
}

async function runWindowsOwnedInternal(options: OwnedProcessOptions, diagnostic: OwnerDiagnostic): Promise<OwnedProcessResult> {
  if (process.platform !== 'win32') throw ownerFailure('OWNER_WINDOWS_ONLY');
  if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
  const pinnedCwd = options.cwd;
  const originalOwned = options.owned;
  let pinnedOwned: OwnedLaunch | undefined;
  try {
    pinnedOwned = originalOwned
      ? Object.freeze({
          binary: Object.freeze({ ...originalOwned.binary }),
          target: Object.freeze({ root: originalOwned.target.root, ref: Object.freeze({ ...originalOwned.target.ref }) }),
          beforeSpawn: originalOwned.beforeSpawn,
        })
      : undefined;
  } catch {
    throw ownerFailure('OWNER_BAD_OPTIONS');
  }
  let maxBytes: number;
  let input: Buffer;
  let startFrame: Buffer;
  let inputFrame: Buffer;
  let helperPath: string;
  let helperEnv: NodeJS.ProcessEnv;
  let startEnv: Record<string, string>;
  const requestId = pinnedOwned?.target.ref.attemptId ?? randomUUID();
  try {
    if (!fullyQualifiedWindowsPath(options.executable) || !fullyQualifiedWindowsPath(pinnedCwd)) throw ownerFailure('OWNER_BAD_OPTIONS');
    if (
      !Array.isArray(options.argv) ||
      options.argv.length > 256 ||
      options.argv.some((arg) => typeof arg !== 'string' || arg.includes('\0'))
    )
      throw ownerFailure('OWNER_BAD_OPTIONS');
    if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_TIMEOUT_MS)
      throw ownerFailure('OWNER_BAD_LIMITS');
    maxBytes = options.maxBytes ?? MAX_FRAME;
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FRAME) throw ownerFailure('OWNER_BAD_LIMITS');
    if (options.env !== undefined && (options.env === null || typeof options.env !== 'object' || Array.isArray(options.env)))
      throw ownerFailure('OWNER_BAD_OPTIONS');
    input = Buffer.from(options.input ?? '');
    if (input.length > MAX_FRAME) throw ownerFailure('OWNER_INPUT_TOO_LARGE');
    helperPath = pinnedOwned?.binary.exe ?? options.helperPath ?? resolve(root, 'app/native-bin/win32-x64/ProcessOwner.exe');
    if (pinnedOwned) {
      if (!fullyQualifiedWindowsPath(pinnedOwned.binary.exe)) throw ownerFailure('OWNER_UNAVAILABLE');
      if (!/^[0-9a-f]{64}$/.test(pinnedOwned.binary.sha256)) throw ownerFailure('OWNER_UNAVAILABLE');
      if (!ownerBinaryMatches(pinnedOwned.binary)) throw ownerFailure('OWNER_UNAVAILABLE');
      verifyOwnedTarget(pinnedOwned.target, pinnedCwd);
    }
    startEnv = safeEnv({ ...process.env, ...(options.env ?? {}) }, pinnedOwned !== undefined);
    helperEnv = safeEnv();
    const json = Buffer.from(
      JSON.stringify({
        protocol: 1,
        requestId,
        executable: options.executable,
        cwd: pinnedCwd,
        argv: options.argv,
        env: startEnv,
        timeoutMs: options.timeoutMs,
        maxBytes,
      }),
      'utf8',
    );
    startFrame = frame(1, json);
    inputFrame = frame(2, input);
  } catch (error) {
    if (error instanceof OwnedProcessError) throw error;
    diagnostic.osCode ??= ownerOsCode(error);
    throw ownerFailure('OWNER_BAD_OPTIONS');
  }
  let child: ChildProcess;
  diagnostic.phase = 'helper-spawn';
  try {
    const args = pinnedOwned
      ? ['--receipt-v1', pinnedOwned.target.root, pinnedOwned.target.ref.profileId, pinnedOwned.target.ref.ownerId]
      : [];
    child = spawn(helperPath, args, {
      cwd: resolve(helperPath, '..'),
      env: helperEnv,
      windowsHide: true,
      detached: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    diagnostic.osCode ??= ownerOsCode(error);
    throw ownerFailure('OWNER_UNAVAILABLE');
  }
  if (!child.stdout || !child.stdin) {
    child.kill();
    throw ownerFailure('OWNER_UNAVAILABLE');
  }
  const reader = new ByteReader(child.stdout);
  let helperCloseInfo: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  let resolveHelperClose!: (info: { code: number | null; signal: NodeJS.Signals | null }) => void;
  const helperClosed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
    resolveHelperClose = resolveClose;
  });
  child.once('close', (code, signal) => {
    helperCloseInfo = { code, signal };
    resolveHelperClose(helperCloseInfo);
  });
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let helperSpawnError = false;
  let helperRegistrationFailed = false;
  let streamError = false;
  let outerDeadlineExpired = false;
  let startSent = false;
  let stopSent = false;
  let callbackFailed = false;
  child.on('error', (error) => {
    helperSpawnError = true;
    diagnostic.osCode ??= ownerOsCode(error);
  });
  try {
    options.onHelper?.(child);
  } catch {
    helperSpawnError = true;
    helperRegistrationFailed = true;
  }
  child.stdin?.on('error', (error) => {
    streamError = true;
    diagnostic.osCode ??= ownerOsCode(error);
  });
  child.stdout?.on('error', (error) => {
    streamError = true;
    diagnostic.osCode ??= ownerOsCode(error);
  });
  child.stderr?.on('error', (error) => {
    streamError = true;
    diagnostic.osCode ??= ownerOsCode(error);
  });
  child.stderr?.resume();
  let resolved = false;
  const stop = () => {
    if (!startSent) {
      if (!child.killed) child.kill();
      return;
    }
    if (stopSent) return;
    stopSent = true;
    void writeFrame(child, frame(3)).catch(() => undefined);
  };
  options.signal?.addEventListener('abort', stop, { once: true });
  if (options.signal?.aborted) stop();
  const overallBudget = READY_TIMEOUT_MS + (pinnedOwned ? ADMISSION_TIMEOUT_MS : 0) + options.timeoutMs + CLEANUP_TIMEOUT_MS;
  const overallDeadline = performance.now() + overallBudget;
  const overallTimer = setTimeout(() => {
    outerDeadlineExpired = true;
    if (!child.killed) child.kill();
  }, overallBudget);
  try {
    diagnostic.phase = 'ready';
    const readyDeadline = performance.now() + READY_TIMEOUT_MS;
    const readyHeader = await readWithin(reader, 5, READY_TIMEOUT_MS, () => {
      if (!child.killed) child.kill();
    });
    if (!readyHeader) {
      if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
      if (helperSpawnError) throw ownerFailure('OWNER_UNAVAILABLE');
      throw ownerFailure('OWNER_READY_TIMEOUT');
    }
    if (readyHeader[0] !== READY || readyHeader.readUInt32LE(1) !== 1) throw ownerFailure('OWNER_NOT_READY');
    const readyVersion = await readWithin(reader, 1, Math.max(0, readyDeadline - performance.now()), () => {
      if (!child.killed) child.kill();
    });
    if (!readyVersion) {
      if (helperSpawnError) throw ownerFailure('OWNER_UNAVAILABLE');
      throw ownerFailure('OWNER_NOT_READY');
    }
    if (readyVersion[0] !== 1) throw ownerFailure('OWNER_NOT_READY');
    // Buffered bytes can win readWithin(0); only a complete, timely READY admits the callback.
    const readyAt = performance.now();
    if (readyAt >= readyDeadline) throw ownerFailure('OWNER_READY_TIMEOUT');
    const admissionDeadline = readyAt + ADMISSION_TIMEOUT_MS;
    if (helperRegistrationFailed) throw ownerFailure('OWNER_UNAVAILABLE');
    if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
    diagnostic.phase = 'admission';
    if (pinnedOwned) {
      try {
        verifyOwnedTarget(pinnedOwned.target, pinnedCwd);
      } catch (error) {
        diagnostic.reason ??= 'target-before';
        throw error;
      }
      if (!ownerBinaryMatches(pinnedOwned.binary)) {
        diagnostic.reason ??= 'binary-before';
        throw ownerFailure('OWNER_UNAVAILABLE');
      }
      if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
      if (performance.now() >= admissionDeadline) {
        diagnostic.reason ??= 'admission-deadline';
        throw ownerFailure('OWNER_UNAVAILABLE');
      }
      let callbackResult: unknown;
      try {
        callbackResult = pinnedOwned.beforeSpawn();
      } catch {
        diagnostic.reason ??= 'callback';
        throw ownerFailure('OWNER_CALLBACK_FAILED');
      }
      let thenable = false;
      try {
        thenable =
          callbackResult != null &&
          (typeof callbackResult === 'object' || typeof callbackResult === 'function') &&
          typeof (callbackResult as PromiseLike<unknown>).then === 'function';
      } catch {
        thenable = true;
      }
      if (thenable) {
        void Promise.resolve(callbackResult).catch(() => undefined);
        diagnostic.reason ??= 'callback';
        throw ownerFailure('OWNER_CALLBACK_FAILED');
      }
      if (originalOwned) {
        let bindingMatches = false;
        try {
          bindingMatches =
            originalOwned.binary.exe === pinnedOwned!.binary.exe &&
            originalOwned.binary.sha256 === pinnedOwned!.binary.sha256 &&
            originalOwned.target.root === pinnedOwned!.target.root &&
            originalOwned.target.ref.profileId === pinnedOwned!.target.ref.profileId &&
            originalOwned.target.ref.attemptId === pinnedOwned!.target.ref.attemptId &&
            originalOwned.target.ref.ownerId === pinnedOwned!.target.ref.ownerId;
        } catch {
          /* Treat mutated or hostile getters as a failed binding check. */
        }
        if (!bindingMatches) {
          diagnostic.reason ??= 'binding';
          throw ownerFailure('OWNER_UNAVAILABLE');
        }
      }
      if (options.cwd !== pinnedCwd) {
        diagnostic.reason ??= 'cwd';
        throw ownerFailure('OWNER_BAD_OPTIONS');
      }
      if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
      try {
        verifyOwnedTarget(pinnedOwned.target, pinnedCwd);
      } catch (error) {
        diagnostic.reason ??= 'target-after';
        throw error;
      }
      if (!ownerBinaryMatches(pinnedOwned.binary)) {
        diagnostic.reason ??= 'binary-after';
        throw ownerFailure('OWNER_UNAVAILABLE');
      }
      // Synchronous guards can outlive a timer callback. Bound the last hash as well as beforeSpawn.
      const admittedAt = performance.now();
      if (admittedAt >= admissionDeadline || admittedAt >= overallDeadline) {
        diagnostic.reason ??= 'admission-deadline';
        throw ownerFailure('OWNER_UNAVAILABLE');
      }
    }
    if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
    // Calling write is the admission point; do it synchronously after READY and the final checks.
    diagnostic.phase = 'start';
    const control = child.stdin;
    if (!control || control.destroyed) throw ownerFailure('OWNER_CONTROL_CLOSED');
    startSent = true;
    diagnostic.startSent = true;
    if (!control.write(startFrame))
      await new Promise<void>((ok, fail) => {
        control.once('drain', ok);
        control.once('error', fail);
      });
    if (options.signal?.aborted) stop();
    else {
      diagnostic.phase = 'input';
      await writeFrame(child, inputFrame);
    }

    diagnostic.phase = 'running';
    const remainingOverall = () => Math.max(0, overallDeadline - performance.now());
    while (true) {
      const header = await readWithin(reader, 5, remainingOverall(), () => {
        outerDeadlineExpired = true;
        if (!child.killed) child.kill();
      });
      if (!header) {
        if (outerDeadlineExpired) throw ownerFailure('OWNER_OUTER_DEADLINE');
        if (helperSpawnError) throw ownerFailure('OWNER_UNAVAILABLE');
        if (streamError) throw ownerFailure('OWNER_STREAM_FAILED');
        throw ownerFailure('OWNER_DONE_MISSING');
      }
      const kind = header[0]!;
      const length = header.readUInt32LE(1);
      if (kind === STDOUT || kind === STDERR) {
        if (length < 1 || length > MAX_OUTPUT_CHUNK) throw ownerFailure('OWNER_BAD_FRAME');
        if (kind === STDOUT) {
          if (length > maxBytes - stdoutBytes) throw ownerFailure('OWNER_OUTPUT_LIMIT');
          stdoutBytes += length;
        } else {
          if (length > maxBytes - stderrBytes) throw ownerFailure('OWNER_OUTPUT_LIMIT');
          stderrBytes += length;
        }
      } else if (kind === DONE) {
        if (length < 1 || length > MAX_DONE) throw ownerFailure('OWNER_BAD_DONE_STATE');
      } else {
        throw ownerFailure('OWNER_BAD_FRAME');
      }
      const payload = await readWithin(reader, length, remainingOverall(), () => {
        outerDeadlineExpired = true;
        if (!child.killed) child.kill();
      });
      if (!payload) throw ownerFailure('OWNER_TRUNCATED_FRAME');
      if (kind === STDOUT || kind === STDERR) {
        if (callbackFailed) continue;
        const chunks = kind === STDOUT ? stdoutChunks : stderrChunks;
        const callback = kind === STDOUT ? options.onStdout : options.onStderr;
        let callbackResult: void | Promise<void>;
        try {
          callbackResult = callback?.(payload);
        } catch {
          callbackFailed = true;
          stop();
          continue;
        }
        let thenable = false;
        try {
          thenable =
            callbackResult !== null &&
            (typeof callbackResult === 'object' || typeof callbackResult === 'function') &&
            typeof (callbackResult as PromiseLike<void>).then === 'function';
        } catch {
          thenable = true;
        }
        if (thenable) {
          void Promise.resolve(callbackResult).catch(() => undefined);
          callbackFailed = true;
          stop();
          continue;
        }
        chunks.push(payload);
        continue;
      }
      diagnostic.phase = 'terminal';
      const done = parseDone(payload, requestId, pinnedOwned !== undefined);
      const terminalDeadline = Math.min(performance.now() + 1000, overallDeadline);
      const remaining = () => Math.max(0, terminalDeadline - performance.now());
      const eof = await settleWithin(reader.read(1), remaining(), () => {
        if (!child.killed) child.kill();
      });
      if (eof.timedOut) throw ownerFailure('OWNER_TERMINAL_TIMEOUT');
      if (eof.value !== null) throw ownerFailure('OWNER_TRAILING_DATA');
      const closed = await settleWithin(helperClosed, remaining(), () => {
        if (!child.killed) child.kill();
      });
      if (closed.timedOut) throw ownerFailure('OWNER_TERMINAL_TIMEOUT');
      const expectedHelperExit = done.errorCode ? 2 : 0;
      if (closed.value.signal !== null || closed.value.code !== expectedHelperExit) throw ownerFailure('OWNER_HELPER_EXIT_FAILED');
      if (outerDeadlineExpired || performance.now() > overallDeadline) throw ownerFailure('OWNER_OUTER_DEADLINE');
      const errorCode = done.errorCode ?? (callbackFailed ? 'OWNER_CALLBACK_FAILED' : undefined);
      resolved = true;
      return {
        ...done,
        ...(errorCode ? { errorCode } : {}),
        ...(callbackFailed ? { callbackError: true } : {}),
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      };
    }
  } catch (error) {
    if (!child.killed) child.kill();
    if (!(error instanceof OwnedProcessError)) diagnostic.osCode ??= ownerOsCode(error);
    const callbackError = callbackFailed || (error instanceof OwnedProcessError && error.callbackError);
    if (options.signal?.aborted) throw ownerFailure(startSent ? 'OWNER_ABORT_UNVERIFIED' : 'OWNER_ABORTED', callbackError);
    if (helperSpawnError) {
      if (diagnostic.phase === 'admission' && !diagnostic.startSent) diagnostic.reason ??= 'helper-error';
      throw ownerFailure('OWNER_UNAVAILABLE', callbackError);
    }
    if (error instanceof OwnedProcessError) throw ownerFailure(error.code, callbackError);
    // The underlying process error can include data that must not appear in owner diagnostics.
    throw ownerFailure(outerDeadlineExpired ? 'OWNER_OUTER_DEADLINE' : 'OWNER_FAILED', callbackError);
  } finally {
    options.signal?.removeEventListener('abort', stop);
    if (overallTimer) clearTimeout(overallTimer);
    if (!resolved && !child.killed) child.kill();
  }
}
