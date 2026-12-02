import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const READY = 4;
const STDOUT = 5;
const STDERR = 6;
const DONE = 7;
const MAX_FRAME = 1024 * 1024;
const MAX_TIMEOUT_MS = 24 * 60 * 60 * 1000;
const READY_TIMEOUT_MS = 2000;
const CLEANUP_TIMEOUT_MS = 5000;
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));
const SAFE_HELPER_ERRORS = new Set([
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
  'OWNER_INTERNAL',
]);
const STOP_REASONS = new Set(['TIMEOUT', 'LIMIT', 'STOP', 'EOF', 'CONTROL_ERROR']);

class OwnerFailure extends Error {}

function ownerFailure(code: string): OwnerFailure {
  return new OwnerFailure(code);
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
  onStdout?: (chunk: Buffer) => void | Promise<void>;
  onStderr?: (chunk: Buffer) => void | Promise<void>;
}

export interface OwnedProcessResult {
  requestId: string;
  code: number | null;
  exitCode: number | null;
  localStop: 'verified' | 'unverified';
  stopReason?: 'TIMEOUT' | 'LIMIT' | 'STOP' | 'EOF' | 'CONTROL_ERROR';
  stdout: Buffer;
  stderr: Buffer;
  errorCode?: string;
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

function safeEnv(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const allowed = ['SystemRoot', 'TEMP', 'TMP', 'PYTHONUTF8', 'PYTHONDONTWRITEBYTECODE'];
  const result: Record<string, string> = {};
  for (const key of allowed) {
    const value = env[key];
    if (value !== undefined) result[key] = value;
  }
  return result;
}

/**
 * Internal Windows-only process owner transport. The caller owns policy, validation, and callbacks.
 * The helper is deliberately a separate process so KILL_ON_JOB_CLOSE remains effective if this host dies.
 */
export async function runWindowsOwned(options: OwnedProcessOptions): Promise<OwnedProcessResult> {
  if (process.platform !== 'win32') throw ownerFailure('OWNER_WINDOWS_ONLY');
  if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1 || options.timeoutMs > MAX_TIMEOUT_MS)
    throw ownerFailure('OWNER_BAD_LIMITS');
  const maxBytes = options.maxBytes ?? MAX_FRAME;
  if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > MAX_FRAME) throw ownerFailure('OWNER_BAD_LIMITS');
  const input = Buffer.from(options.input ?? '');
  if (input.length > MAX_FRAME) throw ownerFailure('OWNER_INPUT_TOO_LARGE');
  const helperPath = options.helperPath ?? resolve(root, 'app/native-bin/win32-x64/ProcessOwner.exe');
  const helperEnv = safeEnv();
  const child = spawn(helperPath, [], { cwd: options.cwd, env: helperEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const reader = new ByteReader(child.stdout!);
  const requestId = randomUUID();
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  let helperSpawnError = false;
  let streamError = false;
  let outerDeadlineExpired = false;
  let startSent = false;
  let stopSent = false;
  let callbackFailed = false;
  child.on('error', () => {
    helperSpawnError = true;
  });
  child.stdin?.on('error', () => {
    streamError = true;
  });
  child.stdout?.on('error', () => {
    streamError = true;
  });
  child.stderr?.on('error', () => {
    streamError = true;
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
  const overallTimer = setTimeout(
    () => {
      outerDeadlineExpired = true;
      if (!child.killed) child.kill();
    },
    READY_TIMEOUT_MS + options.timeoutMs + CLEANUP_TIMEOUT_MS,
  );
  try {
    const readyFrame = await readWithin(reader, 6, READY_TIMEOUT_MS, () => {
      if (!child.killed) child.kill();
    });
    if (!readyFrame) {
      if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
      if (helperSpawnError) throw ownerFailure('OWNER_SPAWN_FAILED');
      throw ownerFailure('OWNER_READY_TIMEOUT');
    }
    if (readyFrame[0] !== READY || readyFrame.readUInt32LE(1) !== 1 || readyFrame[5] !== 1) throw ownerFailure('OWNER_NOT_READY');
    if (options.signal?.aborted) throw ownerFailure('OWNER_ABORTED');
    const start = {
      protocol: 1,
      requestId,
      executable: resolve(options.executable),
      cwd: resolve(options.cwd),
      argv: options.argv,
      env: safeEnv({ ...process.env, ...options.env }),
      timeoutMs: options.timeoutMs,
      maxBytes,
    };
    const json = Buffer.from(JSON.stringify(start), 'utf8');
    await writeFrame(child, frame(1, json));
    startSent = true;
    if (options.signal?.aborted) stop();
    else await writeFrame(child, frame(2, input));

    while (true) {
      const header = await reader.read(5);
      if (!header) {
        if (outerDeadlineExpired) throw ownerFailure('OWNER_OUTER_DEADLINE');
        if (helperSpawnError) throw ownerFailure('OWNER_SPAWN_FAILED');
        if (streamError) throw ownerFailure('OWNER_STREAM_FAILED');
        throw ownerFailure('OWNER_DONE_MISSING');
      }
      const kind = header[0]!;
      const length = header.readUInt32LE(1);
      if (length > MAX_FRAME) throw ownerFailure('OWNER_BAD_FRAME');
      const payload = await reader.read(length);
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
      if (kind !== DONE) throw ownerFailure('OWNER_BAD_FRAME');
      const done = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as Partial<OwnedProcessResult>;
      if (done.requestId !== requestId) throw ownerFailure('OWNER_BAD_DONE_ID');
      if (done.localStop !== 'verified' && done.localStop !== 'unverified') throw ownerFailure('OWNER_BAD_DONE_STATE');
      if (done.code !== null && !Number.isInteger(done.code)) throw ownerFailure('OWNER_BAD_DONE_STATE');
      if (done.exitCode !== null && !Number.isInteger(done.exitCode)) throw ownerFailure('OWNER_BAD_DONE_STATE');
      if (done.stopReason != null && !STOP_REASONS.has(done.stopReason)) throw ownerFailure('OWNER_BAD_DONE_STATE');
      const errorCode = callbackFailed
        ? 'OWNER_CALLBACK_FAILED'
        : done.errorCode == null
          ? undefined
          : SAFE_HELPER_ERRORS.has(done.errorCode)
            ? done.errorCode
            : 'OWNER_HELPER_ERROR';
      resolved = true;
      return {
        requestId,
        code: done.code ?? null,
        exitCode: done.exitCode ?? null,
        localStop: done.localStop,
        ...(done.stopReason ? { stopReason: done.stopReason } : {}),
        ...(errorCode ? { errorCode } : {}),
        stdout: Buffer.concat(stdoutChunks),
        stderr: Buffer.concat(stderrChunks),
      };
    }
  } catch (error) {
    if (!child.killed) child.kill();
    if (options.signal?.aborted) throw ownerFailure(startSent ? 'OWNER_ABORT_UNVERIFIED' : 'OWNER_ABORTED');
    if (helperSpawnError) throw ownerFailure('OWNER_SPAWN_FAILED');
    if (error instanceof OwnerFailure) throw error;
    // The underlying process error can include data that must not appear in owner diagnostics.
    throw ownerFailure(outerDeadlineExpired ? 'OWNER_OUTER_DEADLINE' : 'OWNER_FAILED');
  } finally {
    options.signal?.removeEventListener('abort', stop);
    if (overallTimer) clearTimeout(overallTimer);
    if (!resolved && !child.killed) child.kill();
  }
}
