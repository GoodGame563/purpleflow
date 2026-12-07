import type { JobSourceRunIdentity, JobSourceRunStart } from '../model/job-search-source-run.js';
import type { RunFile } from '../model/run.js';
import type { SourcePackageRunIdentity, SourcePackageRunStart } from '../model/source-package-run.js';
import type { ProjectMembersService } from './project-members.js';
import { hashJobValue } from './job-search-documents.js';
import path from 'node:path';

export class JobSourceRunError extends Error {
  constructor(readonly code: 'SOURCE_TASK_UNKNOWN' | 'SOURCE_TASK_UNAVAILABLE') {
    super(code);
    this.name = 'JobSourceRunError';
  }
}
/** Same physical single-member scope used by job/site package creation. This snapshot is not renderer authority. */
export function sourcePackageProjectAuthority(projects: ProjectMembersService, projectId: string): { root: string; authorityHash: string } {
  const members = projects.getMembers(projectId);
  if (members.members.length !== 1) throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
  for (const member of members.members) projects.verifyMember(member);
  const access = projects.getProjectAccess(projectId);
  if (access.memberVersion !== members.version) throw new JobSourceRunError('SOURCE_TASK_UNAVAILABLE');
  return { root: members.members[0].root, authorityHash: hashJobValue({ members, access }) };
}
/** Same synchronous host assertion at the existing engine, role-runner and test-command effect boundaries. */
export function assertJobSourceRunAuthority(
  run: RunFile,
  authorize?: (run: RunFile, phase?: 'initial-save') => void,
  phase?: 'initial-save',
): void {
  if (!run.sourcePackage) return;
  try {
    parseSourcePackageRunIdentity(run.sourcePackage);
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

/** v1 remains the original exact job parser. A site assignment cannot masquerade as a JobSourceRef. */
export function parseSourcePackageRunIdentity(value: unknown): SourcePackageRunIdentity {
  if (value && typeof value === 'object' && Object.getOwnPropertyDescriptor(value, 'version')?.value === 1)
    return parseJobSourceRunIdentity(value);
  const keys = ['version', 'kind', 'projectId', 'automationId', 'briefRevision', 'purpose', 'requestKey', 'requestHash', 'authorityHash'];
  const raw = exact(value, keys);
  if (
    Reflect.ownKeys(raw).length !== keys.length ||
    keys.some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value');
    }) ||
    raw.version !== 2 ||
    raw.kind !== 'site-automation' ||
    raw.purpose !== 'create' ||
    typeof raw.briefRevision !== 'number' ||
    !Number.isSafeInteger(raw.briefRevision) ||
    raw.briefRevision < 1 ||
    typeof raw.requestHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.requestHash) ||
    typeof raw.authorityHash !== 'string' ||
    !/^[a-f0-9]{64}$/.test(raw.authorityHash)
  )
    return invalid();
  const siteId = (id: unknown): string => (typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(id) ? id : invalid());
  return Object.freeze({
    version: 2,
    kind: 'site-automation',
    projectId: siteId(raw.projectId),
    automationId: siteId(raw.automationId),
    briefRevision: raw.briefRevision,
    purpose: 'create',
    requestKey: siteId(raw.requestKey),
    requestHash: raw.requestHash,
    authorityHash: raw.authorityHash,
  });
}
export function parseSourcePackageRunStart(value: unknown): SourcePackageRunStart {
  const raw = exact(value, ['id', 'identity']);
  if (
    Reflect.ownKeys(raw).length !== 2 ||
    ['id', 'identity'].some((key) => {
      const descriptor = Object.getOwnPropertyDescriptor(raw, key);
      return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value');
    })
  )
    return invalid();
  if (typeof raw.id !== 'string' || !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(raw.id))
    return invalid();
  return Object.freeze({ id: raw.id, identity: parseSourcePackageRunIdentity(raw.identity) });
}
export function sameSourcePackageRun(run: RunFile, start: SourcePackageRunStart, projectPath: string): boolean {
  try {
    const root = (value: string) => (process.platform === 'win32' ? path.resolve(value).toLowerCase() : path.resolve(value));
    return (
      run.id === start.id &&
      root(run.projectPath) === root(projectPath) &&
      run.mode === 'task' &&
      run.workspace === 'worktree' &&
      hashJobValue(parseSourcePackageRunIdentity(run.sourcePackage)) === hashJobValue(start.identity)
    );
  } catch {
    return false;
  }
}
