import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AdapterBinding, AdapterCall, AdapterConnectionRecord, AdapterContext, AdapterPreview, Json } from '../model/adapters.js';
import type { ProgramAdapterConnection, ProgramAdapterRegistration } from '../model/program-adapters.js';
import { AdapterConnectionStore } from '../adapters/connections.js';
import { inspect, install } from '../adapters/packages.js';
import { canonical, validate } from '../adapters/schema.js';
import { AdapterService, type AdapterServiceConnection } from '../adapters/service.js';
import { invoke } from '../adapters/transport.js';
import type { LocalOwnerPort } from '../windows-receipts.js';
import type { ProjectMembersService } from './project-members.js';
import { writeAtomic } from '../store.js';
import { killGroup } from '../proc.js';
import type { HarnessAdapterBinding } from '../model/harness.js';
import type { HarnessAdapterExecution, HarnessAdapterPort } from './harness-adapters.js';

const hash = (value: Json) => createHash('sha256').update(canonical(value)).digest('hex');
const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
export class ProgramAdapterError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ProgramAdapterError';
  }
}
const fail = (code: string): never => {
  throw new ProgramAdapterError(code);
};
function publicText(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || value.length > 512 || value.includes('\0')) fail('ADAPTER_SCOPE_REQUIRED');
}

/** Trusted desktop facade: Context, package copies and transport ports never come from renderer JSON. */
export class ProgramAdapters {
  private readonly connections: AdapterConnectionStore;
  private readonly operations: AdapterService;
  private readonly registrations: string;
  private readonly stageCalls = new Map<
    string,
    { binding: HarnessAdapterBinding; admission: Parameters<HarnessAdapterPort['execute']>[4] }
  >();

  constructor(
    private readonly ports: {
      dataDir: string;
      authorizedHost: boolean;
      owner?: LocalOwnerPort;
      members(): ProjectMembersService;
      gitHead(root: string): Promise<string>;
    },
  ) {
    this.connections = new AdapterConnectionStore(ports.dataDir);
    this.registrations = path.join(ports.dataDir, 'adapters', 'registrations');
    const transport: typeof invoke = (preview, request, group, events, admission) =>
      invoke(preview, request, group, events, admission, ports.owner);
    this.operations = new AdapterService(ports.dataDir, {
      authorizedHost: ports.authorizedHost,
      resolve: async (ctx, binding) => this.resolve(ctx, binding),
      authorizeSpawn: (ctx, binding, snapshot, dispatch) => {
        const fresh = this.resolve(ctx, binding);
        if (fresh.epoch !== snapshot.epoch || fresh.digest !== snapshot.digest || canonical(fresh.config) !== canonical(snapshot.config))
          fail('ADAPTER_CONNECTION_CHANGED');
        if (ctx.source === 'stage') {
          const call = this.stageCalls.get(`${ctx.runId}:${ctx.executionId}`);
          if (!call || !dispatch) fail('ADAPTER_STAGE_DISPATCH_UNAVAILABLE');
          this.assertStageBinding(ctx, call!.binding);
          call!.admission(dispatch!.key, dispatch!.method);
        }
      },
      invoke: transport,
      cancel: (key) => killGroup(`adapter:${key}`),
      canResume: (ctx) => ctx.source === 'owner',
      ...(ports.owner ? { invokeVerified: transport } : {}),
    });
  }

  private project(projectPath: string) {
    if (!path.isAbsolute(projectPath) || !samePath(fs.realpathSync.native(projectPath), projectPath))
      fail('ADAPTER_PHYSICAL_PROJECT_REQUIRED');
    const members = this.ports.members();
    const matches = members.listProjectMembers().filter((project) => project.members.some((member) => samePath(member.root, projectPath)));
    if (matches.length !== 1) return fail('ADAPTER_PROJECT_NOT_REGISTERED');
    const project = matches[0];
    const member = project.members.find((member) => samePath(member.root, projectPath))!;
    members.verifyMember(member);
    return { project, member };
  }

  private context(projectPath: string): AdapterContext {
    const { project } = this.project(projectPath);
    return { project: project.projectId, source: 'owner', principalId: 'owner' };
  }

  private metadata(record: AdapterConnectionRecord): AdapterPreview {
    // Validate the ID through the connection store before building any path.
    this.connections.read(record.connectionId);
    const file = path.join(this.registrations, `${record.connectionId}.json`);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || !samePath(fs.realpathSync.native(file), file))
      fail('ADAPTER_METADATA_CHANGED');
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as AdapterPreview;
    if (
      stored.digest !== record.digest ||
      stored.dataDir !== this.ports.dataDir ||
      stored.installedPath !== path.join(this.ports.dataDir, 'adapters', 'packages', record.digest)
    )
      fail('ADAPTER_METADATA_CHANGED');
    return stored;
  }

  private view(record: AdapterConnectionRecord): ProgramAdapterConnection {
    const preview = this.metadata(record);
    const { secretRefs: _refs, repair: _repair, ...publicRecord } = record;
    return { record: publicRecord, manifest: preview.manifest, runtimePath: preview.runtimePath };
  }

  private resolve(ctx: AdapterContext, binding: AdapterBinding): AdapterServiceConnection {
    if (ctx.source === 'stage' && !this.stageCalls.has(`${ctx.runId}:${ctx.executionId}`))
      return fail('ADAPTER_STAGE_DISPATCH_UNAVAILABLE');
    const project = this.ports.members().getMembers(ctx.project);
    for (const member of project.members) this.ports.members().verifyMember(member);
    const record = this.connections.read(binding.connectionId);
    if (record.project !== ctx.project || record.revision !== binding.revision || !record.trusted || record.revoked)
      return fail('ADAPTER_ACCESS');
    const preview = this.metadata(record);
    const operation = preview.manifest.operations.find((operation) => operation.id === binding.operation);
    if (!operation || validate(operation.input, binding.input)) return fail('ADAPTER_INPUT_SCHEMA');
    if (Object.values(operation.secrets).some((names) => names.length > 0)) return fail('ADAPTER_SECRET_BINDING_UNAVAILABLE');
    if (
      validate(preview.manifest.config, record.config) ||
      hash(record.config) !== record.configHash ||
      hash(preview.manifest.operations as unknown as Json) !== record.operationsHash
    )
      return fail('ADAPTER_CONFIG_CHANGED');
    return {
      preview,
      revision: record.revision,
      destination: record.destination,
      config: record.config,
      digest: record.digest,
      epoch: hash({
        connection: record.epoch,
        project: project.version,
        access: this.ports.members().getProjectAccess(ctx.project).accessVersion,
      }),
      rights: record.rights,
      trusted: record.trusted,
      revoked: record.revoked,
      secrets: async (method) => {
        if (operation.secrets[method].length) return fail('ADAPTER_SECRET_BINDING_UNAVAILABLE');
        return {};
      },
    };
  }

  private assertStageBinding(ctx: AdapterContext, binding: HarnessAdapterBinding) {
    const record = this.connections.read(binding.connectionId);
    if (
      record.project !== ctx.project ||
      record.revision !== binding.revision ||
      record.digest !== binding.digest ||
      record.configHash !== binding.configHash ||
      record.accountId !== binding.accountId ||
      record.destination !== binding.destination ||
      record.epoch !== binding.epoch ||
      record.revoked ||
      !record.trusted
    )
      fail('ADAPTER_STAGE_BINDING_CHANGED');
    const preview = this.metadata(record);
    const operation = preview.manifest.operations.find((operation) => operation.id === binding.operation);
    if (!operation || operation.access !== 'read') return fail('ADAPTER_STAGE_WRITE_UNAVAILABLE');
    return operation;
  }

  async executeStage(
    projectPath: string,
    binding: HarnessAdapterBinding,
    timeoutMs: number,
    execution: HarnessAdapterExecution,
    admission: Parameters<HarnessAdapterPort['execute']>[4],
  ) {
    const owner = this.context(projectPath);
    const ctx: AdapterContext = { ...owner, source: 'stage', principalId: 'harness', ...execution };
    if (this.assertStageBinding(ctx, binding).timeoutMs !== timeoutMs) fail('ADAPTER_STAGE_TIMEOUT_CHANGED');
    const key = `${ctx.runId}:${ctx.executionId}`;
    if (this.stageCalls.has(key)) fail('ADAPTER_STAGE_ALREADY_ACTIVE');
    this.stageCalls.set(key, { binding: structuredClone(binding), admission });
    try {
      return await this.operations.submit(ctx, {
        connectionId: binding.connectionId,
        revision: binding.revision,
        operation: binding.operation,
        input: binding.input,
        intent: `${execution.runId}:${execution.attempt}:${execution.executionId}`,
      });
    } finally {
      this.stageCalls.delete(key);
    }
  }

  async stopStage(projectPath: string, key: string) {
    await this.operations.stop(this.context(projectPath), key);
  }

  async inspect(projectPath: string, directory: string, runtimePath: string | null) {
    this.project(projectPath);
    return inspect(directory, runtimePath, this.ports.dataDir);
  }

  async register(projectPath: string, input: ProgramAdapterRegistration) {
    const { project, member } = this.project(projectPath);
    if (input.trust !== true) fail('ADAPTER_TRUST_REQUIRED');
    publicText(input.destination);
    publicText(input.accountId);
    const preview = await inspect(input.directory, input.runtimePath, this.ports.dataDir);
    if (preview.digest !== input.digest) fail('PACKAGE_CHANGED');
    const issue = validate(preview.manifest.config, input.config);
    if (issue) fail(`ADAPTER_CONFIG_SCHEMA:${issue.path}`);
    if (
      !input.modes ||
      typeof input.modes !== 'object' ||
      Array.isArray(input.modes) ||
      Object.keys(input.modes).length !== preview.manifest.operations.length ||
      preview.manifest.operations.some((operation) => !['forbidden', 'ask', 'automatic'].includes(input.modes[operation.id]))
    )
      fail('ADAPTER_RIGHTS_REQUIRED');
    const gitSha = await this.ports.gitHead(member.root);
    await install(preview);
    const connectionId = randomUUID();
    const revision = randomUUID();
    const record: AdapterConnectionRecord = {
      version: 1,
      connectionId,
      project: project.projectId,
      packageId: preview.manifest.id,
      revision,
      digest: preview.digest,
      manifestHash: createHash('sha256')
        .update(fs.readFileSync(path.join(preview.installedPath!, 'adapter.json')))
        .digest('hex'),
      runtimeHash: preview.runtimeHash ?? preview.fileHashes.find((file) => file.path === preview.manifest.entry)!.sha256,
      gitSha,
      destination: input.destination,
      accountId: input.accountId,
      config: structuredClone(input.config),
      configHash: hash(input.config),
      operationsHash: hash(preview.manifest.operations as unknown as Json),
      epoch: 1,
      policyEpoch: 1,
      trustEpoch: 1,
      trusted: true,
      revoked: false,
      secretRefs: {},
      rights: preview.manifest.operations.map((operation) => ({
        connectionId,
        revision,
        destination: input.destination,
        operation: operation.id,
        capability: operation.capability,
        mode: input.modes[operation.id],
      })),
    };
    // Installation creates and checks profile/adapters parents. Publish metadata before
    // the connection: an interrupted registration can leave only an inert orphan.
    fs.mkdirSync(this.registrations, { recursive: true, mode: 0o700 });
    if (!samePath(fs.realpathSync.native(this.registrations), this.registrations) || fs.lstatSync(this.registrations).isSymbolicLink())
      fail('ADAPTER_METADATA_CHANGED');
    writeAtomic(path.join(this.registrations, `${connectionId}.json`), JSON.stringify(preview));
    // Membership may change during inspection/copy/Git. Do not publish under stale authority.
    const current = this.project(projectPath);
    if (current.project.projectId !== project.projectId || current.project.version !== project.version) fail('ADAPTER_PROJECT_CHANGED');
    return this.view(this.connections.create(record));
  }

  async list(projectPath: string) {
    const ctx = this.context(projectPath);
    return this.connections
      .list()
      .filter((record) => record.project === ctx.project)
      .map((record) => this.view(record));
  }

  async revoke(projectPath: string, connectionId: string, epoch: number) {
    const ctx = this.context(projectPath);
    if (this.connections.read(connectionId).project !== ctx.project) fail('ADAPTER_ACCESS');
    return this.view(
      this.connections.update(connectionId, epoch, (record) => {
        record.revoked = true;
        record.trusted = false;
        record.trustEpoch++;
        record.policyEpoch++;
      }),
    );
  }
  preflight(projectPath: string, binding: AdapterBinding) {
    return this.operations.preflight(this.context(projectPath), binding);
  }
  submit(projectPath: string, call: AdapterCall) {
    return this.operations.submit(this.context(projectPath), call);
  }
  history(projectPath: string) {
    return this.operations.list(this.context(projectPath));
  }
  async action(projectPath: string, key: string, seq: number, action: 'approve' | 'deny' | 'reconcile' | 'retry' | 'stop') {
    const ctx = this.context(projectPath);
    // Always check project ownership even for actions that do not send anything.
    const row = await this.operations.get(ctx, key);
    if (row.context.source === 'stage' && action !== 'stop') fail('ADAPTER_STAGE_ACTION_UNAVAILABLE');
    if (action === 'approve' || action === 'deny') return this.operations.decide(ctx, key, seq, action === 'approve');
    if (action === 'reconcile') return this.operations.reconcile(ctx, key);
    if (action === 'retry') return this.operations.retry(ctx, key, seq);
    if (action === 'stop') {
      return this.operations.stop(ctx, key);
    }
    return fail('ADAPTER_ACTION');
  }
  recover() {
    return this.operations.recover();
  }
  close() {
    return this.operations.close();
  }
}
