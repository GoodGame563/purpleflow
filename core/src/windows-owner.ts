import { randomUUID } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const READY = 4;
const STDOUT = 5;
const STDERR = 6;
const DONE = 7;
const MAX_FRAME = 1024 * 1024;
const root = resolve(fileURLToPath(new URL('../..', import.meta.url)));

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
  onStdout?: (chunk: Buffer) => void;
  onStderr?: (chunk: Buffer) => void;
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
  if (payload.byteLength > MAX_FRAME) throw new RangeError('OWNER_FRAME_TOO_LARGE');
  const result = Buffer.allocUnsafe(5 + payload.byteLength);
  result[0] = kind;
  result.writeUInt32LE(payload.byteLength, 1);
  Buffer.from(payload).copy(result, 5);
  return result;
}

async function writeFrame(child: ChildProcess, bytes: Buffer): Promise<void> {
  const input = child.stdin;
  if (!input || input.destroyed) throw new Error('OWNER_CONTROL_CLOSED');
  if (!input.write(bytes))
    await new Promise<void>((resolveWrite, reject) => {
      input.once('drain', resolveWrite);
      input.once('error', reject);
    });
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
  if (process.platform !== 'win32') throw new Error('OWNER_WINDOWS_ONLY');
  const input = Buffer.from(options.input ?? '');
  if (input.length > MAX_FRAME) throw new RangeError('OWNER_INPUT_TOO_LARGE');
  const helperPath = options.helperPath ?? resolve(root, 'app/native-bin/win32-x64/ProcessOwner.exe');
  const helperEnv = safeEnv();
  const child = spawn(helperPath, [], { cwd: options.cwd, env: helperEnv, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
  const reader = new ByteReader(child.stdout!);
  const requestId = randomUUID();
  const stdoutChunks: Buffer[] = [];
  const stderrChunks: Buffer[] = [];
  child.stderr?.resume();
  let resolved = false;
  const stop = () => {
    void writeFrame(child, frame(3)).catch(() => undefined);
  };
  try {
    const readyHeader = await reader.read(5);
    const readyPayload = await reader.read(1);
    if (!readyHeader || !readyPayload || readyHeader[0] !== READY || readyHeader.readUInt32LE(1) !== 1 || readyPayload[0] !== 1)
      throw new Error('OWNER_NOT_READY');
    const start = {
      protocol: 1,
      requestId,
      executable: resolve(options.executable),
      cwd: resolve(options.cwd),
      argv: options.argv,
      env: safeEnv({ ...process.env, ...options.env }),
      timeoutMs: options.timeoutMs,
      maxBytes: options.maxBytes ?? MAX_FRAME,
    };
    const json = Buffer.from(JSON.stringify(start), 'utf8');
    await writeFrame(child, frame(1, json));
    await writeFrame(child, frame(2, input));
    options.signal?.addEventListener('abort', stop, { once: true });
    if (options.signal?.aborted) stop();

    while (true) {
      const header = await reader.read(5);
      if (!header) throw new Error('OWNER_DONE_MISSING');
      const kind = header[0]!;
      const length = header.readUInt32LE(1);
      if (length > MAX_FRAME) throw new Error('OWNER_BAD_FRAME');
      const payload = await reader.read(length);
      if (!payload) throw new Error('OWNER_TRUNCATED_FRAME');
      if (kind === STDOUT || kind === STDERR) {
        const chunks = kind === STDOUT ? stdoutChunks : stderrChunks;
        chunks.push(payload);
        (kind === STDOUT ? options.onStdout : options.onStderr)?.(payload);
        continue;
      }
      if (kind !== DONE) throw new Error('OWNER_BAD_FRAME');
      const done = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(payload)) as Omit<OwnedProcessResult, 'stdout' | 'stderr'>;
      if (done.requestId !== requestId) throw new Error('OWNER_BAD_DONE_ID');
      if (done.localStop !== 'verified' && done.localStop !== 'unverified') throw new Error('OWNER_BAD_DONE_STATE');
      resolved = true;
      return { ...done, stdout: Buffer.concat(stdoutChunks), stderr: Buffer.concat(stderrChunks) };
    }
  } catch (error) {
    if (!child.killed) child.kill();
    if (error instanceof Error && error.message.startsWith('OWNER_')) throw error;
    // The underlying process error can include data that must not appear in owner diagnostics.
    // eslint-disable-next-line preserve-caught-error
    throw new Error('OWNER_FAILED');
  } finally {
    options.signal?.removeEventListener('abort', stop);
    if (!resolved && !child.killed) child.kill();
  }
}
