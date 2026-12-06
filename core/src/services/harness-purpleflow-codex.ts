import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import type { CodexTerminalObservation } from '../agents/codex.js';
import type { Kernel } from '../kernel.js';
import type { Git } from '../git.js';
import { killGroup } from '../proc.js';
import { redactDiagnostics } from '../redact.js';
import type { ProjectMembersService } from './project-members.js';
import type { SnapshotsService } from './snapshots.js';
import type { AgentExecutionRecord, HarnessCodex, HarnessCodexInput, PurpleFlowAgentExecutionRecord } from './harness-codex.js';

const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const samePath = (a: string, b: string) => (process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b);

/** Ordinary PurpleFlow runner. Builtin sandbox boundaries are not strict read isolation. */
export function harnessPurpleFlowCodex(
  k: Kernel,
  services: {
    members(): ProjectMembersService;
    snapshots(): SnapshotsService;
    git(): Git;
  },
): HarnessCodex {
  const live = new Map<string, { cancelled: boolean; done?: Promise<AgentExecutionRecord> }>();
  const file = (id: string, suffix: string) => {
    if (!/^[\w-]{1,200}$/.test(id)) throw new Error('Invalid execution identity');
    return path.join(k.opts.dataDir, 'harness', 'executions', `${id}.${suffix}.json`);
  };
  const exclusive = (name: string, value: unknown) => {
    fs.mkdirSync(path.dirname(name), { recursive: true });
    const fd = fs.openSync(name, 'wx', 0o600);
    try {
      fs.writeFileSync(fd, JSON.stringify(value));
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  };
  const execute = async (input: HarnessCodexInput, ctl: { cancelled: boolean }): Promise<AgentExecutionRecord> => {
    const runtime = input.stage.runtime;
    if (!runtime || input.stage.role !== 'executor') throw new Error('Explicit ordinary executor runtime required');
    const members = services.members();
    const primaryRepoId = await members.withProjectAuthority(input.scope.projectId, ({ project, accessVersion, stages }) => {
      if (project.version !== input.scope.memberVersion || accessVersion !== input.scope.accessVersion)
        throw new Error('Assignment revoked');
      const root = fs.realpathSync.native(input.projectPath);
      const selected = project.members.filter((m) => samePath(m.root, root));
      if (selected.length !== 1) throw new Error('Ambiguous selected member');
      members.verifyMember(selected[0]);
      const id = selected[0].repoId;
      if (Object.keys(input.scope.grants).join(',') !== id || !stages.executor?.[id]) throw new Error('Selected-only assignment required');
      if (input.scope.grants[id] === 'write' && stages.executor[id] !== 'write') throw new Error('Write assignment revoked');
      if (runtime.access === 'builtin-workspace-write' && input.scope.grants[id] !== 'write') throw new Error('Write grant required');
      return id;
    });
    const leases = await services.snapshots().allocate(input.executionId);
    const lease = leases.find((l) => l.repoId === primaryRepoId);
    if (leases.length !== 1 || !lease || JSON.stringify(leases) !== JSON.stringify(input.leases))
      throw new Error('Physical selected lease mismatch');
    const git = services.git();
    if (!(await git.cleanWorktree(lease.path)) || (await git.head(lease.path)) !== lease.base)
      throw new Error('Lease is not a clean initial base');
    const leaseIdentity = fs.statSync(lease.path, { bigint: true });
    const tools = await k.tools(['codex']);
    const invocationFileSha256 = createHash('sha256').update(fs.readFileSync(tools.codex)).digest('hex');
    const leaseDigest = digest({ scope: input.scope, leases });
    const binding = { runId: input.runId, executionId: input.executionId, cycle: input.cycle, primaryRepoId, leaseDigest };
    let terminal: CodexTerminalObservation | undefined;
    let sessionId = '';
    const settings = k.opts.getSettings();
    const launched = await members.withProjectAuthority(input.scope.projectId, async ({ project, accessVersion, stages }) => {
      const selected = project.members.find((m) => m.repoId === primaryRepoId);
      if (
        project.version !== input.scope.memberVersion ||
        accessVersion !== input.scope.accessVersion ||
        !selected ||
        !stages.executor?.[primaryRepoId] ||
        (input.scope.grants[primaryRepoId] === 'write' && stages.executor[primaryRepoId] !== 'write')
      )
        throw new Error('Assignment revoked before dispatch');
      members.verifyMember(selected);
      const currentIdentity = fs.statSync(lease.path, { bigint: true });
      if (
        !samePath(fs.realpathSync.native(input.projectPath), selected.root) ||
        !samePath(fs.realpathSync.native(lease.path), lease.path) ||
        leaseIdentity.dev !== currentIdentity.dev ||
        leaseIdentity.ino !== currentIdentity.ino ||
        !samePath(await git.commonDir(lease.path), selected.commonDir) ||
        (await git.currentBranch(lease.path)) !== lease.branch ||
        (await git.head(lease.path)) !== lease.base ||
        !(await git.cleanWorktree(lease.path))
      )
        throw new Error('Lease identity changed before dispatch');
      if (ctl.cancelled) throw new Error('Execution stopped before dispatch');
      // Exclusive issue and initiation occur under authority; the running promise is awaited outside it.
      exclusive(file(input.executionId, 'issued'), { ...binding, scope: input.scope, leases });
      return {
        promise: k.codex({
          bin: tools.codex,
          cwd: lease.path,
          env: k.opts.env,
          prompt: `${input.request}\n\nРаботайте в выданной рабочей копии. Измените файлы задачи; не меняйте другие проекты или пользовательскую ветку.`,
          systemPrompt: input.instructionText ?? runtime.instructions,
          model: runtime.model,
          effort: runtime.effort,
          sandbox: runtime.access === 'builtin-workspace-write' ? 'workspace-write' : 'read-only',
          ...(runtime.windowsSandbox ? { windowsSandbox: runtime.windowsSandbox } : {}),
          userConfig: false,
          timeoutMs: input.stage.timeoutMs,
          idleTimeoutMs: Math.max(1, settings.agentTimeoutMin) * 60000,
          group: `harness-${input.runId}`,
          proxy: settings.proxy?.baseUrl || settings.proxy?.codexBaseUrl ? settings.proxy : undefined,
          onOutput: (text) =>
            input.onEvent({ at: new Date().toISOString(), stream: 'stdout', text: redactDiagnostics(text, k.opts.env).slice(0, 10000) }),
          onSession: (id) => {
            sessionId = id;
          },
          onStep: (step) =>
            input.onEvent({
              at: new Date().toISOString(),
              stream: 'stdout',
              text: redactDiagnostics(JSON.stringify(step), k.opts.env).slice(0, 10000),
            }),
          onToolObservation: (toolObservation) => {
            const event = {
              at: new Date().toISOString(),
              stream: 'stdout' as const,
              text: `CLI ${toolObservation.operation} ${toolObservation.phase}`,
              toolObservation,
            };
            input.onEvent(event);
          },
          onTerminal: (o) => {
            terminal = o;
          },
        }),
      };
    });
    const result = await launched.promise;
    if (
      ctl.cancelled ||
      !result.ok ||
      !sessionId ||
      !terminal ||
      terminal.code !== 0 ||
      !terminal.turnCompleted ||
      terminal.turnFailed ||
      terminal.killed ||
      terminal.timedOut ||
      terminal.spawnError ||
      terminal.callbackError ||
      terminal.encodingError ||
      terminal.limitExceeded
    )
      throw new Error(`Codex execution did not complete successfully: ${result.error ?? 'missing successful terminal/session or stopped'}`);
    let commitActor: PurpleFlowAgentExecutionRecord['commitActor'] = 'agent';
    // Keep authority through the small coordinator commit, without taking a nested snapshot lock.
    await members.withProjectAuthority(input.scope.projectId, async ({ project, accessVersion, stages }) => {
      const selected = project.members.find((m) => m.repoId === primaryRepoId);
      if (
        project.version !== input.scope.memberVersion ||
        accessVersion !== input.scope.accessVersion ||
        !selected ||
        !stages.executor?.[primaryRepoId] ||
        (input.scope.grants[primaryRepoId] === 'write' && stages.executor[primaryRepoId] !== 'write')
      )
        throw new Error('Assignment revoked before completion');
      members.verifyMember(selected);
      const currentIdentity = fs.statSync(lease.path, { bigint: true });
      if (
        !samePath(fs.realpathSync.native(lease.path), lease.path) ||
        leaseIdentity.dev !== currentIdentity.dev ||
        leaseIdentity.ino !== currentIdentity.ino ||
        !samePath(await git.commonDir(lease.path), selected.commonDir) ||
        (await git.currentBranch(lease.path)) !== lease.branch ||
        !(await git.isAncestor(lease.path, lease.base, await git.head(lease.path)))
      )
        throw new Error('Lease identity changed before completion');
      if (ctl.cancelled) throw new Error('Execution stopped; changes retained in its lease');
      if (!(await git.cleanWorktree(lease.path))) {
        if (runtime.access !== 'builtin-workspace-write') throw new Error('Read-only execution changed its lease');
        if (ctl.cancelled) throw new Error('Execution stopped before coordinator commit; changes retained in its lease');
        await git.commitAll(lease.path, `Harness: ${input.request.slice(0, 120)} (coordinator commit)`);
        commitActor = 'coordinator';
      }
    });
    if (ctl.cancelled) throw new Error('Execution stopped; changes retained in its lease');
    const pins = await services.snapshots().seal(input.executionId);
    if (ctl.cancelled) throw new Error('Execution stopped before completion persistence');
    const oid = pins[primaryRepoId];
    if (oid === lease.base) commitActor = 'unchanged';
    const record: PurpleFlowAgentExecutionRecord = {
      backend: 'purpleflow-codex-v1',
      ...binding,
      invocationFileSha256,
      sessionId,
      response: result.text,
      usage: result.usage,
      terminal,
      exitCode: 0,
      finishedAt: new Date().toISOString(),
      oid,
      leasePath: lease.path,
      branch: lease.branch,
      commitActor,
      readBoundary: 'unconfirmed',
    };
    exclusive(file(input.executionId, 'completed'), record);
    return record;
  };
  return {
    execute(input) {
      if (live.has(input.runId)) return Promise.reject(new Error('Run already has an active executor'));
      const ctl: { cancelled: boolean; done?: Promise<AgentExecutionRecord> } = { cancelled: false };
      live.set(input.runId, ctl);
      ctl.done = execute(input, ctl).finally(() => {
        if (live.get(input.runId) === ctl) live.delete(input.runId);
      });
      return ctl.done;
    },
    async verifyCompletion(runId, executionId, record, cycle) {
      if (
        record.backend !== 'purpleflow-codex-v1' ||
        record.runId !== runId ||
        record.executionId !== executionId ||
        record.cycle !== cycle
      )
        return false;
      try {
        const saved = JSON.parse(fs.readFileSync(file(executionId, 'completed'), 'utf8'));
        const issued = JSON.parse(fs.readFileSync(file(executionId, 'issued'), 'utf8'));
        if (
          JSON.stringify(saved) !== JSON.stringify(record) ||
          issued.runId !== runId ||
          issued.executionId !== executionId ||
          issued.cycle !== cycle ||
          issued.primaryRepoId !== record.primaryRepoId ||
          issued.leaseDigest !== record.leaseDigest ||
          digest({ scope: issued.scope, leases: issued.leases }) !== record.leaseDigest ||
          !record.sessionId ||
          record.terminal.code !== 0 ||
          !record.terminal.turnCompleted ||
          record.terminal.turnFailed ||
          record.terminal.killed ||
          record.terminal.timedOut ||
          record.terminal.spawnError ||
          record.terminal.callbackError ||
          record.terminal.encodingError ||
          record.terminal.limitExceeded
        )
          return false;
        const pins = await services.snapshots().seal(executionId);
        return pins[record.primaryRepoId] === record.oid;
      } catch {
        return false;
      }
    },
    async stop(runId) {
      const ctl = live.get(runId);
      if (!ctl) return;
      ctl.cancelled = true;
      await killGroup(`harness-${runId}`);
      await ctl.done?.catch(() => undefined);
    },
  };
}
