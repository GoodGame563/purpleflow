import type { JobSourceRunIdentity, JobSourceRunStart } from '../model/job-search-source-run.js';
import type { RunFile } from '../model/run.js';
import { hashJobValue } from './job-search-documents.js';
import path from 'node:path';

export class JobSourceRunError extends Error {
  constructor(readonly code: 'SOURCE_TASK_UNKNOWN' | 'SOURCE_TASK_UNAVAILABLE') {
    super(code);
    this.name = 'JobSourceRunError';
  }
}
/** Same synchronous host assertion at the existing engine, role-runner and test-command effect boundaries. */
export function assertJobSourceRunAuthority(
  run: RunFile,
  authorize?: (run: RunFile, phase?: 'initial-save') => void,
  phase?: 'initial-save',
): void {
  if (!run.sourcePackage) return;
  try {
    parseJobSourceRunIdentity(run.sourcePackage);
    if (run.mode !== 'task' || run.workspace !== 'worktree' || !authorize) throw new Error('unavailable');
    const result = authorize(run, phase) as unknown;
    if (result !== undefined) {
      if (result instanceof Promise) void result.catch(() => {});
      throw new Error('unavailable');
    }
  } catch {
    throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
  }
}
const invalid = (): never => {
  throw new JobSourceRunError('SOURCE_TASK_UNKNOWN');
};
function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    Object.keys(value).sort().join(',') !== [...keys].sort().join(',')
  )
    return invalid();
  return value as Record<string, unknown>;
}
const token = (value: unknown): string => {
  if (typeof value !== 'string' || value.length > 512 || !/^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value)) return invalid();
  return value;
};
export function parseJobSourceRunIdentity(value: unknown): JobSourceRunIdentity {
  const raw = exact(value, ['version', 'projectId', 'source', 'requestKey', 'requestHash', 'authorityHash']);
  const source = exact(raw.source, ['id', 'version']);
  if (
    raw.version !== 1 ||
    !Number.isSafeInteger(source.version) ||
    Number(source.version) < 1 ||
    typeof raw.requestHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.requestHash) ||
    typeof raw.authorityHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.authorityHash)
  )
    return invalid();
  return Object.freeze({
    version: 1,
    projectId: token(raw.projectId),
    source: Object.freeze({ id: token(source.id), version: Number(source.version) }),
    requestKey: token(raw.requestKey),
    requestHash: raw.requestHash,
    authorityHash: raw.authorityHash,
  });
}
export function parseJobSourceRunStart(value: unknown): JobSourceRunStart {
  const raw = exact(value, ['id', 'identity']);
  if (typeof raw.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(raw.id))
    return invalid();
  return Object.freeze({ id: raw.id, identity: parseJobSourceRunIdentity(raw.identity) });
}
export function sameJobSourceRun(run: RunFile, start: JobSourceRunStart, projectPath: string): boolean {
  try {
    const root = (value: string) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
    return (
      run.id === start.id &&
      root(run.projectPath) === root(projectPath) &&
      run.mode === 'task' &&
      run.workspace === 'worktree' &&
      hashJobValue(parseJobSourceRunIdentity(run.sourcePackage)) === hashJobValue(start.identity)
    );
  } catch {
    return false;
  }
}
