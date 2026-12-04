import { spawn as spawnProcess } from 'node:child_process';
import type { ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash } from 'node:crypto';
import { TextDecoder } from 'node:util';
import path from 'node:path';
import { parseUniqueJson } from '../adapters/manifest.js';

/** mode is the full stat.st_mode, including S_IFREG; permission-only manifests must convert explicitly. */
export type LinuxFileIdentity = { path: string; dev: number; ino: number; uid: number; mode: number; size: number; sha256: string };
export type LinuxProcessIdentity = { pid: number; startTicks: string; pidNamespaceInode: string; namespacePid: number };
export type LinuxStartSpec = {
  protocol: 1;
  kind: 'start';
  runId: string;
  executionId: string;
  cycle: number;
  nonce: string;
  profileId: string;
  attemptId: string;
  ownerId: string;
  runtime: {
    codex: LinuxFileIdentity;
    bwrap: LinuxFileIdentity;
    supervisorSha256: string;
    closure: readonly { source: string; target: string; identity: LinuxFileIdentity }[];
  };
  transfer: {
    inputBundle: string;
    outputBundle: string;
    expectedInputSha256: string;
    leaseDigest: string;
    expectedBase: string;
    branch: string | null;
    access: 'read' | 'write';
  };
  task: {
    request: string;
    model: string;
    effort: string;
    instructions: string;
    tools: readonly string[];
    qa?: { file: string; nonce: string; witness?: LinuxFileIdentity };
  };
  timeoutMs: number;
};
type Binding = Pick<LinuxStartSpec, 'protocol' | 'runId' | 'executionId' | 'cycle' | 'nonce' | 'profileId' | 'attemptId' | 'ownerId'> & {
  leaseDigest: string;
};
type ProcessProof = {
  supervisor: LinuxProcessIdentity;
  namespaceInit: LinuxProcessIdentity;
  codex: LinuxProcessIdentity;
  cliSha256: string;
};
export type LinuxTerminalReceipt = Binding &
  ProcessProof & {
    kind: 'terminal';
    reason: 'completed' | 'stop' | 'timeout' | 'eof' | 'failed';
    code: number | null;
    stop: 'verified' | 'unverified';
    namespaceExited: boolean;
    descendantsGone: boolean;
    reaped: boolean;
    streamsEOF: boolean;
    /** Actual HEAD metadata, including a null parent for an unchanged initial commit. Import validates ancestry. */
    view: { path: string; dev: number; ino: number; branch: string | null; base: string; oid: string; parent: string | null; tree: string };
    candidateBundle: { path: string; sha256: string } | null;
    network: 'shared-host-loopback-unqualified';
    finishedAt: string;
    receiptDigest: string;
  };

const LIMIT = 1024 * 1024;
const MAX_FRAMES = 16384;
const CLI_SHA256 = 'd4ecbfd77bf580de8e10c5c6f1044939e85f239338cb47b865bfae282d664dcc';
const HASH = /^[a-f0-9]{64}$/;
const OID = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const DECIMAL = /^[1-9][0-9]*$/;
const BINDING = ['protocol', 'runId', 'executionId', 'cycle', 'nonce', 'profileId', 'attemptId', 'ownerId'] as const;
const FRAME_BINDING = [...BINDING, 'leaseDigest'];
const PROOF = ['supervisor', 'namespaceInit', 'codex', 'cliSha256'] as const;
const TERMINAL = [
  ...FRAME_BINDING,
  ...PROOF,
  'kind',
  'reason',
  'code',
  'stop',
  'namespaceExited',
  'descendantsGone',
  'reaped',
  'streamsEOF',
  'view',
  'candidateBundle',
  'network',
  'finishedAt',
  'receiptDigest',
];
const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const exact = (v: unknown, fields: readonly string[]): v is Record<string, unknown> =>
  object(v) && Object.keys(v).length === fields.length && fields.every((k) => Object.hasOwn(v, k));
const integer = (v: unknown, min = 0): v is number => Number.isSafeInteger(v) && (v as number) >= min;
const text = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && !v.includes('\0');
const linuxPath = (v: unknown): v is string =>
  text(v) && v.length <= 4096 && v.startsWith('/') && !v.includes('\\') && path.posix.normalize(v) === v;
const hash = (v: unknown): v is string => typeof v === 'string' && HASH.test(v);
const oid = (v: unknown): v is string => typeof v === 'string' && OID.test(v);

function fileIdentity(v: unknown): v is LinuxFileIdentity {
  return (
    exact(v, ['path', 'dev', 'ino', 'uid', 'mode', 'size', 'sha256']) &&
    linuxPath(v.path) &&
    integer(v.dev) &&
    integer(v.ino, 1) &&
    integer(v.uid) &&
    integer(v.mode) &&
    (v.mode & 0o170000) === 0o100000 &&
    integer(v.size) &&
    hash(v.sha256)
  );
}
function processIdentity(v: unknown): v is LinuxProcessIdentity {
  return (
    exact(v, ['pid', 'startTicks', 'pidNamespaceInode', 'namespacePid']) &&
    integer(v.pid, 1) &&
    typeof v.startTicks === 'string' &&
    DECIMAL.test(v.startTicks) &&
    typeof v.pidNamespaceInode === 'string' &&
    DECIMAL.test(v.pidNamespaceInode) &&
    integer(v.namespacePid, 1)
  );
}
function binding(spec: LinuxStartSpec, v: Record<string, unknown>): boolean {
  return BINDING.every((key) => v[key] === spec[key]) && v.leaseDigest === spec.transfer.leaseDigest;
}
function proof(spec: LinuxStartSpec, v: Record<string, unknown>): boolean {
  if (!processIdentity(v.supervisor) || !processIdentity(v.namespaceInit) || !processIdentity(v.codex)) return false;
  const { supervisor, namespaceInit, codex } = v;
  return (
    new Set([supervisor.pid, namespaceInit.pid, codex.pid]).size === 3 &&
    namespaceInit.namespacePid === 1 &&
    codex.namespacePid > 1 &&
    namespaceInit.pidNamespaceInode === codex.pidNamespaceInode &&
    supervisor.pidNamespaceInode !== codex.pidNamespaceInode &&
    v.cliSha256 === CLI_SHA256 &&
    spec.runtime.codex.sha256 === CLI_SHA256
  );
}
function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (object(v))
    return `{${Object.keys(v)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonical(v[key])}`)
      .join(',')}}`;
  return JSON.stringify(v);
}
function terminalShape(spec: LinuxStartSpec, v: unknown): v is LinuxTerminalReceipt {
  if (!exact(v, TERMINAL) || !binding(spec, v) || !proof(spec, v) || v.kind !== 'terminal') return false;
  if (
    !['completed', 'stop', 'timeout', 'eof', 'failed'].includes(v.reason as string) ||
    (v.code !== null && !Number.isSafeInteger(v.code)) ||
    !['verified', 'unverified'].includes(v.stop as string)
  )
    return false;
  if (!['namespaceExited', 'descendantsGone', 'reaped', 'streamsEOF'].every((key) => typeof v[key] === 'boolean')) return false;
  if (
    !exact(v.view, ['path', 'dev', 'ino', 'branch', 'base', 'oid', 'parent', 'tree']) ||
    !linuxPath(v.view.path) ||
    !integer(v.view.dev) ||
    !integer(v.view.ino, 1) ||
    v.view.branch !== spec.transfer.branch ||
    v.view.base !== spec.transfer.expectedBase ||
    !oid(v.view.base) ||
    !(v.view.parent === null ? v.view.oid === v.view.base : oid(v.view.parent)) ||
    !oid(v.view.oid) ||
    !oid(v.view.tree)
  )
    return false;
  if (
    v.candidateBundle !== null &&
    (!exact(v.candidateBundle, ['path', 'sha256']) ||
      v.candidateBundle.path !== spec.transfer.outputBundle ||
      !hash(v.candidateBundle.sha256))
  )
    return false;
  if (
    v.network !== 'shared-host-loopback-unqualified' ||
    typeof v.finishedAt !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)$/.test(v.finishedAt) ||
    !Number.isFinite(Date.parse(v.finishedAt)) ||
    !hash(v.receiptDigest)
  )
    return false;
  const { receiptDigest, ...unsigned } = v;
  return createHash('sha256').update(canonical(unsigned), 'utf8').digest('hex') === receiptDigest;
}

/** Checks evidence integrity only; the backend must independently establish the journal's trusted owner. */
export function verifyLinuxReceipt(spec: LinuxStartSpec, receipt: LinuxTerminalReceipt): boolean {
  try {
    validateSpec(spec);
    return (
      terminalShape(spec, receipt) &&
      receipt.stop === 'verified' &&
      receipt.namespaceExited &&
      receipt.descendantsGone &&
      receipt.reaped &&
      receipt.streamsEOF
    );
  } catch {
    return false;
  }
}

export type LinuxTransportFacts = {
  wrapperClosed: boolean;
  stdoutEOF: boolean;
  stderrEOF: boolean;
  /** Linux proof plus observed stream EOF and a clean wrapper close; required for stop/reuse. */
  teardownVerified: boolean;
  wrapperCode: number | null;
  wrapperSignal: NodeJS.Signals | null;
  /** Linux receipt proof only; this does not assert transport teardown. */
  stop: 'verified' | 'unverified';
  receipt?: LinuxTerminalReceipt;
};
export class LinuxTransportError extends Error {
  constructor(
    readonly code: string,
    readonly facts: LinuxTransportFacts,
  ) {
    super(`Linux transport: ${code}`);
    this.name = 'LinuxTransportError';
  }
}

function validateSpec(spec: LinuxStartSpec): void {
  if (
    !exact(spec, [...BINDING, 'kind', 'runtime', 'transfer', 'task', 'timeoutMs']) ||
    spec.protocol !== 1 ||
    spec.kind !== 'start' ||
    !integer(spec.cycle, 1) ||
    !BINDING.filter((key) => key !== 'protocol' && key !== 'cycle').every((key) => text(spec[key]))
  )
    throw new Error('SPEC');
  const r = spec.runtime;
  if (
    !exact(r, ['codex', 'bwrap', 'supervisorSha256', 'closure']) ||
    !fileIdentity(r.codex) ||
    r.codex.sha256 !== CLI_SHA256 ||
    !fileIdentity(r.bwrap) ||
    !hash(r.supervisorSha256) ||
    !Array.isArray(r.closure) ||
    !r.closure.every(
      (item) =>
        exact(item, ['source', 'target', 'identity']) &&
        linuxPath(item.source) &&
        linuxPath(item.target) &&
        fileIdentity(item.identity) &&
        item.identity.path === item.source,
    )
  )
    throw new Error('SPEC');
  const x = spec.transfer;
  if (
    !exact(x, ['inputBundle', 'outputBundle', 'expectedInputSha256', 'leaseDigest', 'expectedBase', 'branch', 'access']) ||
    !linuxPath(x.inputBundle) ||
    !linuxPath(x.outputBundle) ||
    x.inputBundle === x.outputBundle ||
    !hash(x.expectedInputSha256) ||
    !hash(x.leaseDigest) ||
    !oid(x.expectedBase) ||
    !(x.branch === null || text(x.branch)) ||
    !['read', 'write'].includes(x.access)
  )
    throw new Error('SPEC');
  const t = spec.task;
  if (
    !object(t) ||
    !exact(t, ['request', 'model', 'effort', 'instructions', 'tools', ...(Object.hasOwn(t, 'qa') ? ['qa'] : [])]) ||
    typeof t.request !== 'string' ||
    !text(t.model) ||
    !text(t.effort) ||
    typeof t.instructions !== 'string' ||
    !Array.isArray(t.tools) ||
    !t.tools.every(text) ||
    new Set(t.tools).size !== t.tools.length
  )
    throw new Error('SPEC');
  if (
    t.qa !== undefined &&
    (!object(t.qa) ||
      !exact(t.qa, ['file', 'nonce', ...(Object.hasOwn(t.qa, 'witness') ? ['witness'] : [])]) ||
      !linuxPath(t.qa.file) ||
      !text(t.qa.nonce) ||
      (t.qa.witness !== undefined && !fileIdentity(t.qa.witness)))
  )
    throw new Error('SPEC');
  if (!integer(spec.timeoutMs, 1) || spec.timeoutMs > 86400000) throw new Error('SPEC');
}

type TransportOptions = {
  wslExecutable: string;
  distribution: 'Ubuntu';
  supervisorPath: string;
  env: NodeJS.ProcessEnv;
  /** Test seam only: production always uses node:child_process.spawn. */
  spawn?: typeof spawnProcess;
  graceMs?: number;
};
type Run = { stop: () => Promise<void> };

export function createLinuxTransport(opts: TransportOptions): {
  execute(
    spec: LinuxStartSpec,
    onEvent: (stream: 'stdout' | 'stderr', text: string) => void,
    onAdmission: () => void | Promise<void>,
  ): Promise<LinuxTerminalReceipt>;
  stop(runId: string): Promise<void>;
} {
  if (
    !text(opts.wslExecutable) ||
    !(path.win32.isAbsolute(opts.wslExecutable) || path.posix.isAbsolute(opts.wslExecutable)) ||
    opts.distribution !== 'Ubuntu' ||
    !linuxPath(opts.supervisorPath) ||
    !object(opts.env) ||
    (opts.graceMs !== undefined && (!integer(opts.graceMs, 1) || opts.graceMs > 10000))
  )
    throw new Error('OPTIONS');
  const environment = { ...opts.env };
  const { wslExecutable, supervisorPath } = opts;
  const launch = opts.spawn ?? spawnProcess;
  const graceMs = opts.graceMs ?? 10000;
  const runs = new Map<string, Run>();
  return {
    stop(runId) {
      return runs.get(runId)?.stop() ?? Promise.resolve();
    },
    execute(rawSpec, onEvent, onAdmission) {
      let spec: LinuxStartSpec;
      try {
        validateSpec(rawSpec);
        // Capture the exact request before spawn; callers cannot mutate the live binding later.
        spec = JSON.parse(JSON.stringify(rawSpec)) as LinuxStartSpec;
        if (Buffer.byteLength(JSON.stringify(spec)) > LIMIT) throw new Error('LIMIT');
        if (runs.has(spec.runId)) throw new Error('RUN_ACTIVE');
      } catch (error) {
        return Promise.reject(
          new LinuxTransportError(error instanceof Error ? error.message : 'SPEC', {
            wrapperClosed: false,
            stdoutEOF: false,
            stderrEOF: false,
            teardownVerified: false,
            wrapperCode: null,
            wrapperSignal: null,
            stop: 'unverified',
          }),
        );
      }
      let resolveResult!: (receipt: LinuxTerminalReceipt) => void;
      let rejectResult!: (error: LinuxTransportError) => void;
      const result = new Promise<LinuxTerminalReceipt>((resolve, reject) => {
        resolveResult = resolve;
        rejectResult = reject;
      });
      // A caller may ask stop before attaching its execute rejection handler.
      void result.catch(() => {});
      let child: ChildProcessWithoutNullStreams | undefined;
      let firstError: string | undefined;
      let started: Record<string, unknown> | undefined;
      let admitted = false;
      let receipt: LinuxTerminalReceipt | undefined;
      let settled = false;
      let stopping = false;
      let stopPromise: Promise<void> | undefined;
      let closeSeen = false;
      let wrapperCode: number | null = null;
      let wrapperSignal: NodeJS.Signals | null = null;
      let stdoutEOF = false;
      let stderrEOF = false;
      let pending = Buffer.alloc(0);
      let eventBytes = 0;
      let stderrBytes = 0;
      let frames = 0;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let grace: ReturnType<typeof setTimeout> | undefined;
      const stderrDecoder = new TextDecoder('utf-8', { fatal: true });
      const teardownVerified = (): boolean =>
        Boolean(
          receipt &&
          verifyLinuxReceipt(spec, receipt) &&
          closeSeen &&
          wrapperCode === 0 &&
          wrapperSignal === null &&
          stdoutEOF &&
          stderrEOF,
        );
      const facts = (): LinuxTransportFacts => ({
        wrapperClosed: closeSeen,
        stdoutEOF,
        stderrEOF,
        teardownVerified: teardownVerified(),
        wrapperCode,
        wrapperSignal,
        stop: receipt && verifyLinuxReceipt(spec, receipt) ? 'verified' : 'unverified',
        ...(receipt ? { receipt } : {}),
      });
      const settle = () => {
        if (settled) return;
        settled = true;
        // Release only this verified session; ambiguous ownership stays quarantined.
        if (teardownVerified() && runs.get(spec.runId) === run) runs.delete(spec.runId);
        clearTimeout(timer);
        clearTimeout(grace);
        // Callers already holding this session's stop promise can still await it after removal.
        if (firstError) rejectResult(new LinuxTransportError(firstError, facts()));
        else if (receipt) resolveResult(receipt);
        else rejectResult(new LinuxTransportError('UNVERIFIED', facts()));
      };
      const write = (value: unknown) => {
        if (!child || child.stdin.destroyed || child.stdin.writableEnded) throw new Error('CONTROL');
        child.stdin.write(`${JSON.stringify(value)}\n`, (error) => {
          if (error) fail('CONTROL');
        });
      };
      const requestStop = () => {
        if (stopping || settled) return;
        stopping = true;
        try {
          write({ protocol: 1, kind: 'stop', executionId: spec.executionId, nonce: spec.nonce });
        } catch {
          firstError ??= 'CONTROL';
        } finally {
          try {
            child?.stdin.end();
          } catch {
            firstError ??= 'CONTROL';
          }
        }
        grace = setTimeout(() => {
          firstError ??= 'UNVERIFIED';
          // This only bounds the Windows wrapper; it supplies no Linux termination evidence.
          try {
            child?.kill();
          } catch {
            /* Cleanup outcome remains unverified. */
          }
          settle();
        }, graceMs);
      };
      const fail = (code: string) => {
        if (settled) return;
        firstError ??= code;
        requestStop();
      };
      const stop = (): Promise<void> => {
        if (!stopPromise) {
          requestStop();
          stopPromise = result.then(
            () => {},
            (error: unknown) => {
              if (!(error instanceof LinuxTransportError) || !error.facts.teardownVerified) throw error;
            },
          );
          void stopPromise.catch(() => {});
        }
        return stopPromise;
      };
      const run: Run = { stop };
      runs.set(spec.runId, run);
      const receive = (line: Buffer) => {
        if (++frames > MAX_FRAMES || line.length > LIMIT) throw new Error('LIMIT');
        let decoded: string;
        try {
          decoded = new TextDecoder('utf-8', { fatal: true }).decode(line);
        } catch {
          throw new Error('UTF8');
        }
        let value: unknown;
        try {
          value = parseUniqueJson(decoded);
        } catch (error) {
          throw new Error(error instanceof Error && error.message === 'DUPLICATE_KEY' ? 'DUPLICATE_KEY' : 'JSON', { cause: error });
        }
        if (!object(value) || !binding(spec, value) || receipt) throw new Error('FRAME');
        switch (value.kind) {
          case 'started': {
            if (started || !exact(value, [...FRAME_BINDING, ...PROOF, 'kind']) || !proof(spec, value)) throw new Error('STARTED');
            started = value;
            // No async callback rejection escapes the transport; a pending stop forbids admission.
            void Promise.resolve()
              .then(() => {
                if (!stopping && !settled) return onAdmission();
              })
              .then(() => {
                if (stopping || settled) return;
                write({ protocol: 1, kind: 'admit', executionId: spec.executionId, nonce: spec.nonce });
                admitted = true;
              })
              .catch(() => fail('ADMISSION'));
            break;
          }
          case 'event': {
            if (
              !started ||
              !admitted ||
              !exact(value, [...FRAME_BINDING, 'kind', 'stream', 'text']) ||
              (value.stream !== 'stdout' && value.stream !== 'stderr') ||
              typeof value.text !== 'string'
            )
              throw new Error('EVENT');
            eventBytes += Buffer.byteLength(value.text);
            if (eventBytes > LIMIT) throw new Error('LIMIT');
            if (!firstError && !stopping) {
              try {
                const returned: unknown = onEvent(value.stream, value.text);
                if (object(returned) && typeof returned.then === 'function') {
                  void Promise.resolve(returned).catch(() => {});
                  throw new Error('CALLBACK');
                }
              } catch {
                throw new Error('CALLBACK');
              }
            }
            break;
          }
          case 'terminal': {
            if (
              !started ||
              (!admitted && !stopping) ||
              !terminalShape(spec, value) ||
              !PROOF.every((key) => canonical(value[key]) === canonical(started![key]))
            )
              throw new Error('TERMINAL');
            receipt = value;
            // Cancellation may attest teardown before admission; it cannot attest executed output.
            if (!admitted && (receipt.reason === 'completed' || receipt.candidateBundle !== null)) fail('NOT_ADMITTED');
            if (!verifyLinuxReceipt(spec, receipt)) fail('UNVERIFIED');
            // A terminal frame never substitutes for the wrapper's actual close event.
            break;
          }
          default:
            throw new Error('KIND');
        }
      };
      try {
        child = launch(
          wslExecutable,
          ['--distribution', 'Ubuntu', '--exec', '/usr/bin/python3', '-I', '-S', '-B', supervisorPath, '--serve'],
          { env: environment, shell: false, stdio: 'pipe', windowsHide: true },
        ) as ChildProcessWithoutNullStreams;
        child.on('error', () => fail('SPAWN'));
        child.stdin.on('error', () => fail('CONTROL'));
        child.stdout.on('error', () => fail('OUTPUT'));
        child.stderr.on('error', () => fail('OUTPUT'));
        child.stdout.on('data', (data: Buffer) => {
          if (settled) return;
          try {
            const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data);
            let offset = 0;
            while (offset < chunk.length) {
              const next = chunk.indexOf(10, offset);
              const end = next < 0 ? chunk.length : next;
              const piece = chunk.subarray(offset, end);
              if (pending.length + piece.length > LIMIT) throw new Error('LIMIT');
              pending = pending.length ? Buffer.concat([pending, piece]) : Buffer.from(piece);
              if (next < 0) break;
              const line = pending;
              pending = Buffer.alloc(0);
              try {
                receive(line);
              } catch (error) {
                const safe = ['LIMIT', 'FRAME', 'STARTED', 'EVENT', 'CALLBACK', 'TERMINAL', 'KIND', 'DUPLICATE_KEY', 'JSON', 'UTF8'];
                fail(error instanceof Error && safe.includes(error.message) ? error.message : 'FRAME');
              }
              offset = next + 1;
            }
          } catch (error) {
            const safe = ['LIMIT', 'FRAME', 'STARTED', 'EVENT', 'CALLBACK', 'TERMINAL', 'KIND', 'DUPLICATE_KEY', 'JSON', 'UTF8'];
            fail(error instanceof Error && safe.includes(error.message) ? error.message : 'FRAME');
          }
        });
        child.stdout.on('end', () => {
          stdoutEOF = true;
          if (pending.length) fail('TRUNCATED');
        });
        child.stderr.on('data', (data: Buffer) => {
          if (settled) return;
          try {
            stderrBytes += data.length;
            if (stderrBytes > LIMIT) throw new Error('LIMIT');
            stderrDecoder.decode(data, { stream: true });
          } catch {
            fail('STDERR');
          }
        });
        child.stderr.on('end', () => {
          stderrEOF = true;
          try {
            stderrDecoder.decode();
          } catch {
            fail('STDERR');
          }
        });
        child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
          if (settled) return;
          closeSeen = true;
          wrapperCode = code;
          wrapperSignal = signal;
          if (!receipt || !stdoutEOF || !stderrEOF || !verifyLinuxReceipt(spec, receipt)) firstError ??= 'UNVERIFIED';
          else if (code !== 0 || signal !== null) firstError ??= 'WRAPPER_EXIT';
          if (firstError) requestStop();
          settle();
        });
        timer = setTimeout(() => {
          fail('TIMEOUT');
        }, spec.timeoutMs + 10000);
        write(spec);
      } catch {
        fail('SPAWN');
      }
      return result;
    },
  };
}
