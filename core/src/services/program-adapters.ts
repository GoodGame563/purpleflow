import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AdapterBinding, AdapterCall, AdapterConnectionRecord, AdapterContext, AdapterPreview, Json } from '../model/adapters.js';
import type { ProgramAdapterConnection, ProgramAdapterRegistration } from '../model/program-adapters.js';
import { AdapterConnectionStore } from '../adapters/connections.js';
import { inspect, install, verifyInstalledPackage } from '../adapters/packages.js';
import { canonical, validate } from '../adapters/schema.js';
import { AdapterService, AdapterServiceError, type AdapterServiceConnection, type AdapterServicePorts } from '../adapters/service.js';
import { invoke, type AdapterOwnedInvocation } from '../adapters/transport.js';
import type { LocalOwnerPort } from '../windows-receipts.js';
import type { ProjectMembersService } from './project-members.js';
import { writeAtomic } from '../store.js';
import { killGroup } from '../proc.js';
import type { HarnessAdapterBinding, PageImport } from '../model/harness.js';
import type { HarnessAdapterExecution, HarnessAdapterPort, HarnessOwnedAdapterResult } from './harness-adapters.js';
import type { AdapterSecretInput, AdapterSecretPort, AdapterSecretScope, AdapterSecretView } from '../model/adapter-secrets.js';
import { AdapterPolicyStore } from '../adapters/policy.js';
import type { AdapterControlProbe } from '../adapters/control-probe.js';
import type { HarnessWindowsEnvelope } from '../model/harness-owner.js';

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
  private accepting = true;
  private readonly connections: AdapterConnectionStore;
  private readonly operations: AdapterService;
  private readonly registrations: string;
  private readonly notificationCalls = new Map<string, { binding: string; admit(): void }>();
  private readonly jobAgentCalls = new Map<string, { binding: string; admit(): void }>();
  private readonly stageCalls = new Map<
    string,
    {
      binding: HarnessAdapterBinding;
      admission: Parameters<HarnessAdapterPort['execute']>[4];
      ownedInvocation?: AdapterOwnedInvocation;
      withInvocation?: Parameters<NonNullable<HarnessAdapterPort['executeOwned']>>[7];
    }
  >();

  constructor(
    private readonly ports: {
      dataDir: string;
      authorizedHost: boolean;
      owner?: LocalOwnerPort;
      members(): ProjectMembersService;
      gitHead(root: string): Promise<string>;
      secrets?: AdapterSecretPort;
      /** Private host qualification mapping, shared by owner/agent/stage calls. Never renderer input. */
      jobTargets?: AdapterServicePorts['jobTargets'];
      /** Synchronous current source/selection check; pins in a graph do not grant authority. */
      assertJobRead?(projectPath: string, binding: HarnessAdapterBinding, scope: PageImport): void;
    },
  ) {
    this.connections = new AdapterConnectionStore(ports.dataDir);
    this.registrations = path.join(ports.dataDir, 'adapters', 'registrations');
    const transport: typeof invoke = (preview, request, group, events, admission, _owner, ownedInvocation, onWritePrepared) =>
      invoke(preview, request, group, events, admission, ports.owner, ownedInvocation, onWritePrepared);
    this.operations = new AdapterService(ports.dataDir, {
      authorizedHost: ports.authorizedHost,
      jobTargets: ports.jobTargets,
      resolve: async (ctx, binding, purpose) => this.resolve(ctx, binding, purpose),
      authorizeSpawn: (ctx, binding, snapshot, dispatch) => {
        if (!this.accepting && dispatch?.method !== 'status') fail('ADAPTER_SERVICE_CLOSING');
        const fresh = this.resolve(ctx, binding, dispatch?.method === 'status' ? 'status' : 'execute');
        if (fresh.epoch !== snapshot.epoch || fresh.digest !== snapshot.digest || canonical(fresh.config) !== canonical(snapshot.config))
          fail('ADAPTER_CONNECTION_CHANGED');
        if (ctx.source === 'stage') {
          const call = this.stageCalls.get(`${ctx.runId}:${ctx.executionId}`);
          if (!call || !dispatch) fail('ADAPTER_STAGE_DISPATCH_UNAVAILABLE');
          this.assertStageBinding(ctx, call!.binding);
          call!.admission(dispatch!.key, dispatch!.method);
        }
        if (ctx.source === 'schedule' && ctx.principalId.startsWith('harness-notifications:')) {
          const call = this.notificationCalls.get(ctx.principalId);
          const currentBinding = {
            connectionId: binding.connectionId,
            revision: binding.revision,
            operation: binding.operation,
            input: binding.input,
          };
          if (!call || call.binding !== canonical(currentBinding)) fail('NOTIFICATION_ADAPTER_UNAVAILABLE');
          const admitted = call!.admit() as unknown;
          if (admitted !== undefined) {
            void Promise.resolve(admitted).catch(() => undefined);
            fail('NOTIFICATION_ADAPTER_UNAVAILABLE');
          }
        }
        if (ctx.source === 'agent' && ctx.principalId.startsWith('jobs:')) {
          const call = this.jobAgentCalls.get(ctx.principalId);
          const shape = {
            connectionId: binding.connectionId,
            revision: binding.revision,
            operation: binding.operation,
            input: binding.input,
          };
          if (!call || call.binding !== canonical(shape)) fail('JOB_AGENT_TURN_UNAVAILABLE');
          const admitted = call!.admit() as unknown;
          if (admitted !== undefined) {
            void Promise.resolve(admitted).catch(() => undefined);
            fail('JOB_AGENT_TURN_UNAVAILABLE');
          }
        }
      },
      invoke: transport,
      ownedInvocation: (ctx, _binding, method) =>
        ctx.source === 'stage' && method === 'execute'
          ? this.stageCalls.get(`${ctx.runId}:${ctx.executionId}`)?.ownedInvocation
          : undefined,
      withInvocation: (ctx, _binding, method, invoke) => {
        const call = ctx.source === 'stage' ? this.stageCalls.get(`${ctx.runId}:${ctx.executionId}`) : undefined;
        return call?.withInvocation ? call.withInvocation(method, invoke) : invoke();
      },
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

  private notificationBinding(projectPath: string, connectionId: string, input: HarnessWindowsEnvelope) {
    if (
      !input ||
      Object.keys(input).sort().join(',') !== 'requestId,requestVersion,text' ||
      !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/.test(input.requestId) ||
      !Number.isSafeInteger(input.requestVersion) ||
      input.requestVersion < 1 ||
      input.text !== 'Harness: требуется ваше участие. Откройте центр запросов.'
    )
      return fail('NOTIFICATION_ADAPTER_UNAVAILABLE');
    const { project } = this.project(projectPath);
    const record = this.connections.read(connectionId);
    const ctx: AdapterContext = { project: project.projectId, source: 'schedule', principalId: 'harness-notifications' };
    const binding: AdapterBinding = { connectionId, revision: record.revision, operation: 'notify', input };
    const connection = this.resolve(ctx, binding);
    const operation = connection.preview.manifest.operations.find((item) => item.id === binding.operation);
    if (!operation) return fail('NOTIFICATION_ADAPTER_UNAVAILABLE');
    if (
      operation.access !== 'write' ||
      operation.capability !== 'generic.notify' ||
      !['https://api.telegram.org', 'https://api.telegram.org/'].includes(record.destination) ||
      operation.secrets.execute.slice().sort().join(',') !== 'botToken,chatId' ||
      operation.secrets.preflight.length !== 0 ||
      operation.secrets.status.length !== 0 ||
      operation.status ||
      operation.idempotency !== 'none' ||
      operation.retry.limit !== 0
    )
      fail('NOTIFICATION_ADAPTER_UNAVAILABLE');
    verifyInstalledPackage(connection.preview);
    const decision = new AdapterPolicyStore(this.ports.dataDir).evaluate(
      ctx.project,
      connection.rights,
      {
        connectionId,
        revision: record.revision,
        operation: operation.id,
        capability: operation.capability,
        destination: record.destination,
      },
      undefined,
      input,
    );
    if (!decision.allowed || decision.mode !== 'automatic') fail('NOTIFICATION_ADAPTER_UNAVAILABLE');
    return { ctx, binding };
  }

  /** Metadata/rights only; no native preflight, credentials resolution or notification dispatch. */
  notificationReady(projectPath: string, connectionId: string): boolean {
    try {
      this.notificationBinding(projectPath, connectionId, {
        requestId: 'notification-readiness',
        requestVersion: 1,
        text: 'Harness: требуется ваше участие. Откройте центр запросов.',
      });
      return true;
    } catch {
      return false;
    }
  }

  /** Fixed notification via the existing protected 05 connection, policy and journal. */
  async sendNotification(projectPath: string, connectionId: string, input: HarnessWindowsEnvelope, intent: string, admit: () => void) {
    const { ctx, binding } = this.notificationBinding(projectPath, connectionId, input);
    ctx.principalId = `harness-notifications:${randomUUID()}`;
    this.notificationCalls.set(ctx.principalId, { binding: canonical(binding as unknown as Json), admit });
    try {
      const row = await this.operations.submit(ctx, { ...binding, intent });
      if (row.state === 'succeeded') {
        const output = row.output;
        return output &&
          typeof output === 'object' &&
          !Array.isArray(output) &&
          Object.keys(output).join(',') === 'accepted' &&
          output.accepted === true
          ? ('delivered' as const)
          : ('unknown' as const);
      }
      if (['dispatching', 'pending', 'unknown'].includes(row.state)) return 'unknown' as const;
      return 'failed' as const;
    } finally {
      this.notificationCalls.delete(ctx.principalId);
    }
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

  private resolve(ctx: AdapterContext, binding: AdapterBinding, purpose: 'execute' | 'status' = 'execute'): AdapterServiceConnection {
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
    // Read-only reconciliation must remain possible after revoking the send credential.
    const requiredMethods = purpose === 'status' ? (['status'] as const) : (['preflight', 'execute'] as const);
    for (const method of requiredMethods)
      for (const name of operation.secrets[method]) {
        const ref = record.secretRefs[name];
        if (
          !this.ports.secrets ||
          !ref ||
          ref.destination !== record.destination ||
          !ref.methods.some((allowed) => allowed === method) ||
          !Number.isSafeInteger(ref.generation)
        )
          return fail('ADAPTER_SECRET_BINDING_UNAVAILABLE');
      }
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
        const names = operation.secrets[method];
        if (!names.length) return {};
        const port = this.ports.secrets;
        if (!port) return fail('ADAPTER_SECRET_BINDING_UNAVAILABLE');
        const current = this.connections.read(record.connectionId);
        if (current.epoch !== record.epoch || current.revoked || !current.trusted) return fail('ADAPTER_CONNECTION_CHANGED');
        const scopes: AdapterSecretScope[] = names.map((name) => {
          const ref = current.secretRefs[name];
          if (!ref || ref.destination !== current.destination || !ref.methods.includes(method))
            return fail('ADAPTER_SECRET_BINDING_UNAVAILABLE');
          return {
            profileId: port.profileId,
            projectId: current.project,
            connectionId: current.connectionId,
            revision: current.revision,
            accountId: current.accountId,
            destination: current.destination,
            name,
            referenceId: ref.referenceId,
            generation: ref.generation,
            methods: ref.methods,
          };
        });
        let values: Record<string, string>;
        try {
          values = await port.resolve({ method, scopes });
        } catch (error) {
          const code = error && typeof error === 'object' && 'code' in error ? String(error.code) : '';
          return fail(
            [
              'ADAPTER_SECRET_CORRUPT',
              'ADAPTER_SECRET_SCOPE',
              'ADAPTER_SECRET_STORAGE',
              'ADAPTER_SECRET_ENCRYPTION_UNAVAILABLE',
              'ADAPTER_SECRET_HOST_UNAVAILABLE',
              'ADAPTER_SECRET_TIMEOUT',
            ].includes(code)
              ? code
              : 'ADAPTER_SECRET_RESOLVE',
          );
        }
        if (
          !values! ||
          typeof values !== 'object' ||
          Array.isArray(values) ||
          Object.keys(values).sort().join(',') !== [...names].sort().join(',') ||
          Object.values(values).some((value) => typeof value !== 'string' || !value || Buffer.byteLength(value) > 65536)
        )
          return fail('ADAPTER_SECRET_RESOLVE');
        return values;
      },
    };
  }

  private secretRecord(input: AdapterSecretInput, requireMethods = false) {
    if (
      !input ||
      typeof input !== 'object' ||
      Object.keys(input).sort().join(',') !== 'connectionId,expectedEpoch,methods,name,projectPath'
    )
      return fail('ADAPTER_SECRET_SCOPE');
    const ctx = this.context(input.projectPath);
    const record = this.connections.read(input.connectionId);
    if (record.project !== ctx.project || record.revoked || !record.trusted) return fail('ADAPTER_ACCESS');
    if (!Number.isSafeInteger(input.expectedEpoch) || record.epoch !== input.expectedEpoch) return fail('ADAPTER_SECRET_STALE');
    const preview = this.metadata(record);
    if (!preview.manifest.secretNames.includes(input.name)) return fail('ADAPTER_SECRET_SCOPE');
    const allowed = this.secretMethods(preview, input.name);
    if (
      !Array.isArray(input.methods) ||
      (requireMethods && !input.methods.length) ||
      new Set(input.methods).size !== input.methods.length ||
      input.methods.some((method) => !allowed.includes(method))
    )
      return fail('ADAPTER_SECRET_SCOPE');
    return { ctx, record, preview };
  }
  private secretMethods(preview: AdapterPreview, name: string) {
    return (['preflight', 'execute', 'status'] as const).filter((method) =>
      preview.manifest.operations.some((operation) => operation.secrets[method].includes(name)),
    );
  }
  private secretView(record: AdapterConnectionRecord): AdapterSecretView {
    const preview = this.metadata(record);
    return {
      connectionId: record.connectionId,
      epoch: record.epoch,
      bindings: preview.manifest.secretNames.map((name) => ({
        name,
        hasValue: Boolean(record.secretRefs[name]) && record.trusted && !record.revoked,
        methods: record.secretRefs[name]?.methods ?? [],
        allowedMethods: this.secretMethods(preview, name),
      })),
    };
  }
  secretBindings(projectPath: string, connectionId: string) {
    const ctx = this.context(projectPath);
    const record = this.connections.read(connectionId);
    if (record.project !== ctx.project) return fail('ADAPTER_ACCESS');
    return this.secretView(record);
  }
  prepareSecret(input: AdapterSecretInput) {
    const { record } = this.secretRecord(input, true);
    if (!this.ports.secrets) return fail('ADAPTER_SECRET_HOST_UNAVAILABLE');
    return {
      scope: {
        profileId: this.ports.secrets.profileId,
        projectId: record.project,
        connectionId: record.connectionId,
        revision: record.revision,
        accountId: record.accountId,
        destination: record.destination,
        name: input.name,
        methods: [...input.methods].sort(),
        generation: record.epoch + 1,
      },
      ...(record.secretRefs[input.name] ? { previousReferenceId: record.secretRefs[input.name].referenceId } : {}),
    };
  }
  publishSecret(input: AdapterSecretInput, scope: AdapterSecretScope) {
    const prepared = this.prepareSecret(input);
    const { referenceId, ...identity } = scope;
    if (
      typeof referenceId !== 'string' ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(referenceId) ||
      canonical(identity as unknown as Json) !== canonical(prepared.scope as unknown as Json)
    )
      return fail('ADAPTER_SECRET_SCOPE');
    const record = this.connections.update(input.connectionId, input.expectedEpoch, (record) => {
      record.secretRefs[input.name] = {
        referenceId,
        destination: record.destination,
        methods: [...input.methods].sort(),
        generation: scope.generation,
      };
      record.policyEpoch++;
    });
    return this.secretView(record);
  }
  revokeSecret(input: AdapterSecretInput) {
    const { record } = this.secretRecord(input);
    const previousReferenceId = record.secretRefs[input.name]?.referenceId;
    const changed = this.connections.update(input.connectionId, input.expectedEpoch, (record) => {
      delete record.secretRefs[input.name];
      record.policyEpoch++;
    });
    return { view: this.secretView(changed), ...(previousReferenceId ? { previousReferenceId } : {}) };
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

  backgroundProgram(projectPath: string, binding: HarnessAdapterBinding, scope?: PageImport) {
    const ctx = this.context(projectPath);
    this.assertStageBinding(ctx, binding);
    // Schema/readiness and all current reference generations are checked before preview and again at issue.
    const connection = this.resolve(ctx, binding);
    this.operations.assertReadAccess(ctx, binding, connection);
    verifyInstalledPackage(connection.preview);
    if (scope?.job?.qualification) {
      if (!this.ports.assertJobRead) fail('JOB_SOURCE_AUTHORITY_UNAVAILABLE');
      this.ports.assertJobRead!(projectPath, binding, scope);
    }
    const preview = connection.preview;
    const script = path.join(preview.installedPath!, ...preview.manifest.entry.split(/[\\/]/));
    const interpreter = preview.manifest.runtime === 'native' ? script : preview.runtimePath;
    if (!interpreter) return fail('ADAPTER_RUNTIME_UNAVAILABLE');
    return { interpreter, script };
  }
  /** Private host catalog. Never projected through CoreApi/IPC; contains no resolved secret values. */
  jobSourceConnections(projectPath: string) {
    const ctx = this.context(projectPath);
    return this.connections
      .list()
      .filter((record) => record.project === ctx.project && record.trusted && !record.revoked)
      .map((record) => record.connectionId);
  }
  jobSourceConnection(projectPath: string, connectionId: string) {
    const { project } = this.project(projectPath);
    for (const member of project.members) this.ports.members().verifyMember(member);
    const record = this.connections.read(connectionId);
    if (record.project !== project.projectId || !record.trusted || record.revoked) return fail('ADAPTER_ACCESS');
    const preview = this.metadata(record);
    if (
      validate(preview.manifest.config, record.config) ||
      hash(record.config) !== record.configHash ||
      hash(preview.manifest.operations as unknown as Json) !== record.operationsHash
    )
      return fail('ADAPTER_CONFIG_CHANGED');
    verifyInstalledPackage(preview);
    return {
      record,
      preview,
      members: project,
      access: this.ports.members().getProjectAccess(project.projectId),
      policy: new AdapterPolicyStore(this.ports.dataDir).read(project.projectId),
    };
  }
  /** Cheap generation check only. Callers must also verify the physical package/Git at disclosure and dispatch boundaries. */
  jobAgentConnectionGeneration(projectId: string, connectionId: string): string {
    const members = this.ports.members().getMembers(projectId);
    for (const member of members.members) this.ports.members().verifyMemberPhysical(member);
    const record = this.connections.read(connectionId);
    if (record.project !== projectId || record.revoked || !record.trusted) return fail('ADAPTER_ACCESS');
    return hash({
      record,
      members,
      access: this.ports.members().getProjectAccess(projectId),
      policy: new AdapterPolicyStore(this.ports.dataDir).read(projectId),
    } as unknown as Json);
  }
  /** Private actual-turn path. A reference does not supply context, inputs, a policy decision or owner consent. */
  async submitJobAgentRead(projectPath: string, principalId: string, call: AdapterCall, admit: () => void) {
    if (!this.accepting || !principalId.startsWith('jobs:') || this.jobAgentCalls.has(principalId))
      return fail('JOB_AGENT_TURN_UNAVAILABLE');
    const owner = this.context(projectPath);
    const snapshot = this.resolve({ ...owner, source: 'agent', principalId }, call);
    const operation = snapshot.preview.manifest.operations.find((row) => row.id === call.operation);
    if (operation?.access !== 'read') return fail('JOB_AGENT_READ_REQUIRED');
    const shape = { connectionId: call.connectionId, revision: call.revision, operation: call.operation, input: call.input };
    const association = { binding: canonical(shape), admit };
    this.jobAgentCalls.set(principalId, association);
    try {
      return await this.operations.submit({ project: owner.project, source: 'agent', principalId }, call);
    } finally {
      if (this.jobAgentCalls.get(principalId) === association) this.jobAgentCalls.delete(principalId);
    }
  }
  readJobAgentOperation(projectPath: string, principalId: string, key: string) {
    const owner = this.context(projectPath);
    return this.operations.get({ project: owner.project, source: 'agent', principalId }, key);
  }
  readJobAgentIntent(projectPath: string, principalId: string, intent: string) {
    const owner = this.context(projectPath);
    return this.operations.readIntentQuiescence({ project: owner.project, source: 'agent', principalId }, intent)?.row ?? null;
  }
  /** Exact immutable page intent, not the last adapter key displayed on a multi-page stage. */
  readStagePageEvidence(projectPath: string, binding: HarnessAdapterBinding, execution: HarnessAdapterExecution, pageNo: number) {
    const ctx: AdapterContext = { ...this.context(projectPath), source: 'stage', principalId: 'harness', ...execution };
    const intent = `${execution.runId}:${execution.attempt}:${execution.executionId}:page:${pageNo}`;
    const proof = this.operations.readIntentQuiescence(ctx, intent);
    if (
      !proof ||
      this.stageCalls.has(`${ctx.runId}:${ctx.executionId}`) ||
      !proof.quiet ||
      proof.unissued ||
      proof.row.state !== 'succeeded' ||
      canonical(proof.row.context as unknown as Json) !== canonical(ctx as unknown as Json) ||
      !proof.executedAt ||
      !proof.executedRef ||
      !Number.isFinite(Date.parse(proof.executedAt)) ||
      proof.row.call.intent !== intent ||
      canonical(proof.row.call.input) !== canonical(binding.input) ||
      proof.row.call.connectionId !== binding.connectionId ||
      proof.row.call.revision !== binding.revision ||
      proof.row.call.operation !== binding.operation ||
      proof.digest !== binding.digest ||
      proof.destination !== binding.destination ||
      hash(proof.config as Json) !== binding.configHash
    )
      return null;
    return { key: proof.row.key, output: proof.row.output, checkedAt: proof.executedAt, ref: proof.executedRef };
  }
  assertBackgroundRead(projectPath: string, binding: HarnessAdapterBinding) {
    const ctx = this.context(projectPath);
    this.assertStageBinding(ctx, binding);
    this.operations.assertReadAccess(ctx, binding, this.resolve(ctx, binding));
  }
  quiescentStage(
    projectPath: string,
    binding: HarnessAdapterBinding,
    execution: HarnessAdapterExecution,
    pageNo: number,
    key: string | null,
  ) {
    const ctx: AdapterContext = { ...this.context(projectPath), source: 'stage', principalId: 'harness', ...execution };
    const intent = `${execution.runId}:${execution.attempt}:${execution.executionId}:page:${pageNo}`;
    const active = this.stageCalls.has(`${ctx.runId}:${ctx.executionId}`);
    const proof = key ? this.operations.readQuiescence(ctx, key) : this.operations.readIntentQuiescence(ctx, intent);
    if (!proof) return { quiet: !active, unissued: true, key: null };
    if (
      proof.row.call.intent !== `${execution.runId}:${execution.attempt}:${execution.executionId}:page:${pageNo}` ||
      canonical(proof.row.call.input) !== canonical(binding.input) ||
      proof.row.call.connectionId !== binding.connectionId ||
      proof.row.call.revision !== binding.revision ||
      proof.row.call.operation !== binding.operation ||
      proof.digest !== binding.digest ||
      proof.destination !== binding.destination ||
      hash(proof.config as Json) !== binding.configHash
    )
      fail('ADAPTER_STAGE_QUIESCENCE_CHANGED');
    return { quiet: proof.quiet && !active, unissued: proof.unissued, key: proof.row.key };
  }

  async executeStage(
    projectPath: string,
    binding: HarnessAdapterBinding,
    timeoutMs: number,
    execution: HarnessAdapterExecution,
    admission: Parameters<HarnessAdapterPort['execute']>[4],
    owned?: {
      pageNo: number;
      invocation: AdapterOwnedInvocation;
      withInvocation?: Parameters<NonNullable<HarnessAdapterPort['executeOwned']>>[7];
    },
  ) {
    if (!this.accepting) fail('ADAPTER_SERVICE_CLOSING');
    const owner = this.context(projectPath);
    const ctx: AdapterContext = { ...owner, source: 'stage', principalId: 'harness', ...execution };
    if (this.assertStageBinding(ctx, binding).timeoutMs !== timeoutMs) fail('ADAPTER_STAGE_TIMEOUT_CHANGED');
    const key = `${ctx.runId}:${ctx.executionId}`;
    if (this.stageCalls.has(key)) fail('ADAPTER_STAGE_ALREADY_ACTIVE');
    if (owned && (!Number.isSafeInteger(owned.pageNo) || owned.pageNo < 1)) fail('ADAPTER_STAGE_PAGE_INVALID');
    this.stageCalls.set(key, {
      binding: structuredClone(binding),
      admission,
      ownedInvocation: owned?.invocation,
      withInvocation: owned?.withInvocation,
    });
    try {
      return await this.operations.submit(ctx, {
        connectionId: binding.connectionId,
        revision: binding.revision,
        operation: binding.operation,
        input: binding.input,
        intent: `${execution.runId}:${execution.attempt}:${execution.executionId}${owned ? `:page:${owned.pageNo}` : ''}`,
      });
    } finally {
      this.stageCalls.delete(key);
    }
  }

  async executeOwnedStage(
    projectPath: string,
    binding: HarnessAdapterBinding,
    timeoutMs: number,
    execution: HarnessAdapterExecution,
    pageNo: number,
    admission: Parameters<HarnessAdapterPort['execute']>[4],
    prepared: ReturnType<LocalOwnerPort['prepare']>,
    withInvocation?: Parameters<NonNullable<HarnessAdapterPort['executeOwned']>>[7],
  ): Promise<HarnessOwnedAdapterResult> {
    let proof: Pick<HarnessOwnedAdapterResult, 'outcome' | 'reply'> = {};
    const operation = await this.executeStage(projectPath, binding, timeoutMs, execution, admission, {
      pageNo,
      withInvocation,
      invocation: {
        prepared,
        completed: (outcome, reply) => {
          proof = { outcome, reply };
        },
      },
    });
    const ctx = operation.context;
    return { operation, unissued: !this.operations.hasExecuteAttempt(ctx, operation.key), ...proof };
  }

  async stopStage(projectPath: string, key: string) {
    await this.operations.stop(this.context(projectPath), key);
  }

  async inspect(projectPath: string, directory: string, runtimePath: string | null) {
    this.project(projectPath);
    return inspect(directory, runtimePath, this.ports.dataDir);
  }

  async register(projectPath: string, input: ProgramAdapterRegistration) {
    if (!this.accepting) fail('ADAPTER_SERVICE_CLOSING');
    const { project, member } = this.project(projectPath);
    if (input.trust !== true) fail('ADAPTER_TRUST_REQUIRED');
    publicText(input.destination);
    publicText(input.accountId);
    const preview = await inspect(input.directory, input.runtimePath, this.ports.dataDir);
    if (!this.accepting) fail('ADAPTER_SERVICE_CLOSING');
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
    if (!this.accepting) fail('ADAPTER_SERVICE_CLOSING');
    return this.operations.preflight(this.context(projectPath), binding);
  }
  submit(projectPath: string, call: AdapterCall) {
    if (!this.accepting) fail('ADAPTER_SERVICE_CLOSING');
    return this.operations.submit(this.context(projectPath), call);
  }
  /** Private source qualification action; not part of CoreApi/IPC or generic raw submit. */
  submitControlProbe(projectPath: string, call: AdapterCall, association: AdapterControlProbe) {
    if (!this.accepting) fail('ADAPTER_SERVICE_CLOSING');
    return this.operations.submitControlProbe(this.context(projectPath), call, association);
  }
  history(projectPath: string) {
    return this.operations.list(this.context(projectPath));
  }
  /** Main-only local process evidence. External ACK and current qualification are separate checks. */
  readNativeWriteProof(projectPath: string, intent: string) {
    const proof = this.operations.readIntentNativeWriteProof(this.context(projectPath), intent);
    if (!proof) return null;
    return {
      ...proof,
      localStop:
        proof.executedRef && this.ports.owner?.lookup(proof.executedRef) === 'verified' ? ('verified' as const) : ('unverified' as const),
    };
  }
  async action(projectPath: string, key: string, seq: number, action: 'approve' | 'deny' | 'reconcile' | 'retry' | 'stop') {
    if (!this.accepting && action !== 'stop' && action !== 'reconcile') fail('ADAPTER_SERVICE_CLOSING');
    const ctx = this.context(projectPath);
    // Always check project ownership even for actions that do not send anything.
    const row = await this.operations.get(ctx, key);
    if (row.context.source === 'stage' && action !== 'stop') fail('ADAPTER_STAGE_ACTION_UNAVAILABLE');
    if (
      row.context.source === 'schedule' &&
      row.context.principalId.startsWith('harness-notifications:') &&
      ['approve', 'retry'].includes(action)
    )
      fail('NOTIFICATION_ADAPTER_ACTION_UNAVAILABLE');
    if (action === 'approve' || action === 'deny') return this.operations.decide(ctx, key, seq, action === 'approve');
    if (action === 'reconcile') return this.operations.reconcile(ctx, key);
    if (action === 'retry') return this.operations.retry(ctx, key, seq);
    if (action === 'stop') {
      if (row.seq !== seq) throw new AdapterServiceError('SEQUENCE');
      return this.operations.stop(ctx, key, seq);
    }
    return fail('ADAPTER_ACTION');
  }
  recover() {
    return this.operations.recover();
  }
  close() {
    this.stopAccepting();
    return this.operations.close();
  }
  stopAccepting() {
    this.accepting = false;
  }
}
