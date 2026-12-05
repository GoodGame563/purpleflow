import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { which } from '../env.js';
import { validateHarnessWorkflow, type HarnessService } from '../harness.js';
import type { BackgroundSchedulePreview, BackgroundProgramIdentity } from '../model/background.js';

export function backgroundDigest(value: unknown): string {
  const canonical = (item: unknown): string => {
    if (item === null || typeof item !== 'object') {
      if (
        typeof item === 'undefined' ||
        typeof item === 'bigint' ||
        typeof item === 'function' ||
        typeof item === 'symbol' ||
        (typeof item === 'number' && !Number.isFinite(item))
      )
        throw new Error('Background input must be JSON');
      return JSON.stringify(item);
    }
    if (Array.isArray(item)) return '[' + Array.from(item, canonical).join(',') + ']';
    if (Object.getPrototypeOf(item) !== Object.prototype) throw new Error('Background input must be plain JSON');
    const record = item as Record<string, unknown>;
    return (
      '{' +
      Object.keys(record)
        .sort()
        .map((key) => JSON.stringify(key) + ':' + canonical(record[key]))
        .join(',') +
      '}'
    );
  };
  return createHash('sha256').update(canonical(value)).digest('hex');
}

export function measuredFile(file: string): { path: string; sha256: string } {
  const physical = fs.realpathSync.native(path.resolve(file));
  const fd = fs.openSync(physical, 'r');
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile()) throw new Error('Program input must be a regular file');
    const sha256 = createHash('sha256').update(fs.readFileSync(fd)).digest('hex');
    const after = fs.fstatSync(fd);
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.size !== after.size ||
      before.mtimeMs !== after.mtimeMs ||
      before.ctimeMs !== after.ctimeMs
    )
      throw new Error('Program input changed during inspection');
    return { path: physical, sha256 };
  } finally {
    fs.closeSync(fd);
  }
}

function rejectMemoryRoute(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  if (Object.hasOwn(value, 'memoryRoute')) throw new Error('STRICT_UNAVAILABLE: background memory routing is unsupported');
  for (const item of Object.values(value)) rejectMemoryRoute(item);
}

/** Uses only the saved graph and measured local files. It grants no permission by itself. */
export class BackgroundAuthority {
  constructor(
    private readonly harness: HarnessService,
    private readonly env: NodeJS.ProcessEnv,
  ) {}

  canonicalProject(project: string): string {
    const physical = fs.realpathSync.native(path.resolve(project));
    const top = this.git(physical, 'rev-parse', '--show-toplevel');
    if (fs.realpathSync.native(top) !== physical) throw new Error('Background project must be the physical repository root');
    return physical;
  }

  private git(project: string, ...args: string[]): string {
    return execFileSync(which('git', this.env) || 'git', ['--no-optional-locks', '-C', project, ...args], {
      env: { ...this.env, GIT_OPTIONAL_LOCKS: '0' },
      windowsHide: true,
      encoding: 'utf8',
      timeout: 10000,
      maxBuffer: 1024 * 1024,
    }).trim();
  }

  async preview(projectInput: string, request: string): Promise<BackgroundSchedulePreview> {
    const project = this.canonicalProject(projectInput);
    const workflow = await this.harness.getWorkflow(project);
    return this.inspect(project, request, workflow);
  }

  inspect(projectInput: string, request: string, workflowInput: unknown): BackgroundSchedulePreview {
    rejectMemoryRoute(workflowInput);
    const workflow = validateHarnessWorkflow(workflowInput);
    if (workflow.version !== 2 || !workflow.stages.length) throw new Error('Background schedule requires a saved graph v2');
    if (typeof request !== 'string' || !request.trim() || request.length > 100000) throw new Error('Invalid background request');
    const project = this.canonicalProject(projectInput);
    const baseSha = this.git(project, 'rev-parse', 'HEAD');
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(baseSha) || this.git(project, 'status', '--porcelain=v1', '--untracked-files=all'))
      throw new Error('Background project must have a clean committed revision');
    const programs: BackgroundProgramIdentity[] = [];
    for (const stage of workflow.stages) {
      if (stage.kind !== 'program' || stage.isolation !== 'trusted-host')
        throw new Error('Background v1 supports trusted-host program graphs only');
      const interpreter = measuredFile(path.isAbsolute(stage.command) ? stage.command : which(stage.command, this.env) || stage.command);
      if (!/^python(?:[0-9.]+)?(?:\.exe)?$/i.test(path.basename(interpreter.path)))
        throw new Error('Background v1 requires a selected Python interpreter');
      let index = 0;
      while (['-u', '-B', '-I'].includes(stage.args[index])) index++;
      const scriptArg = stage.args[index];
      if (!scriptArg || scriptArg.startsWith('-')) throw new Error('Background Python requires a committed script file');
      const script = measuredFile(path.resolve(project, scriptArg));
      const relative = path.relative(project, script.path);
      if (!relative || relative.startsWith('..' + path.sep) || relative === '..' || path.isAbsolute(relative) || !/\.py$/i.test(relative))
        throw new Error('Background script must be inside the physical project');
      this.git(project, 'ls-files', '--error-unmatch', '--', relative);
      programs.push({ stageId: stage.id, interpreter, script });
    }
    const body = { project, request, workflow, baseSha };
    const snapshot = { ...body, digest: backgroundDigest(body) };
    return { snapshot, programs, grantDigest: backgroundDigest({ snapshot: snapshot.digest, programs }) };
  }
}
