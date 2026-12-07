import type { HarnessAdapterBinding, PageImport } from '../model/harness.js';
import type { JobSourceAuthorityRequest, JobSourceAuthority } from '../model/job-search-source-authority.js';
import type {
  JobSourceRecord,
  JobSourceRef,
  JobSourceOperation,
  JobSourceOption,
  JobSourceOperationIdentity,
  JobSourceOptionsResult,
  JobSourceQualificationResult,
  JobSourceQualificationReceipt,
} from '../model/job-search-source-workspace.js';
import type { JobSourceDescriptorOperation, JobSourceReadEvidence, JobSourceReadPins } from '../model/job-search-qualification.js';
import type { ProgramAdapters } from './program-adapters.js';
import type { ProjectMembersService } from './project-members.js';
import {
  readJobSourceDescriptor,
  parseJobSourceReadPins,
  jobSourceDestination,
  JobSourceQualificationError,
} from './job-source-descriptor.js';
import { hashJobValue } from './job-search-documents.js';
import { jobReadPublicSchema, jobReadDraft, jobReadActualInput } from './job-source-read-draft.js';
import type { Json } from '../model/adapters.js';
import { controlApplySnapshot } from './job-control-apply-contract.js';

type Candidate = {
  option: JobSourceOption;
  root: string;
  descriptorHash: string;
  descriptor: JobSourceDescriptorOperation;
  contour: 'control' | null;
};
const same = (a: unknown, b: unknown) => hashJobValue(a) === hashJobValue(b);
function readReceipt(
  pins: JobSourceReadPins,
  identity: JobSourceOperationIdentity,
  evidence: JobSourceReadEvidence,
): JobSourceQualificationReceipt {
  return {
    id: hashJobValue({ version: 1, pins, identity, evidence }),
    identity,
    contour: pins.contour,
    evidenceRefs: [
      `adapter:${evidence.operationKey}`,
      `page:${evidence.runId}:${evidence.executionId}:${evidence.pageNo}`,
      `content:${evidence.contentDigest}`,
      `receipt:${evidence.receiptDigest}`,
    ],
    checkedAt: evidence.checkedAt,
  };
}
const unavailable = (): never => {
  throw new JobSourceQualificationError('JOB_SOURCE_AUTHORITY_UNAVAILABLE');
};
const kindFor = (operation: JobSourceOperation) =>
  operation === 'search'
    ? ('vacancy' as const)
    : operation === 'read-recruiter-messages'
      ? ('recruiter-message' as const)
      : operation === 'read-mail'
        ? ('mail' as const)
        : null;
function controlContract(row: JobSourceDescriptorOperation): boolean {
  const projection = {
    search: ['harness-control-vacancies', 'vacancies'],
    'read-recruiter-messages': ['harness-control-recruiter-messages', 'recruiter-messages'],
    'read-mail': ['harness-control-mail', 'mail'],
  }[row.jobOperation as 'search' | 'read-recruiter-messages' | 'read-mail'];
  return (
    !!projection &&
    row.providerId === 'harness-job-control' &&
    row.destination === 'https://control.jobs.harness.invalid/' &&
    row.access === 'read' &&
    row.capability === (row.jobOperation === 'read-mail' ? 'mail.read' : 'site.read') &&
    row.logicalSourceId === projection[0] &&
    row.streamId === projection[1] &&
    row.normalizerVersion === 'harness-job-page-v1' &&
    row.proofContractId === 'job-read-control-v1'
  );
}

/** Private trusted composition over existing connections, source Store and immutable page evidence.
 * It never invokes a package, publishes a page, creates a claim or certifies account/write access. */
export class JobSourceHost {
  constructor(
    private readonly ports: {
      members(): ProjectMembersService;
      adapters(): ProgramAdapters;
      authority(projectId: string, request: JobSourceAuthorityRequest): JobSourceAuthority;
      evidence(
        root: string,
        pins: JobSourceReadPins,
        identity: JobSourceOperationIdentity,
        kind: 'vacancy' | 'recruiter-message' | 'mail',
      ): JobSourceReadEvidence | null;
      /** Lookup is pure. Only the separate explicit source command may call qualifyApply. */
      applyProof?(projectId: string, candidate: Candidate): JobSourceQualificationResult;
      qualifyApply?(projectId: string, candidate: Candidate): Promise<JobSourceQualificationResult>;
    },
  ) {}

  private candidates(projectId: string, source: JobSourceRecord): Candidate[] {
    const members = this.ports.members().getMembers(projectId);
    // The owner currently chooses a project/connection, not a physical member for this source.
    if (members.members.length !== 1) return unavailable();
    for (const member of members.members) this.ports.members().verifyMember(member);
    const root = members.members[0].root;
    const adapters = this.ports.adapters();
    const ids = source.existingConnectionId ? [source.existingConnectionId] : adapters.jobSourceConnections(root);
    const result: Candidate[] = [];
    for (const id of ids) {
      const snapshot = adapters.jobSourceConnection(root, id);
      if (snapshot.record.project !== projectId) return unavailable();
      const read = readJobSourceDescriptor(snapshot.preview);
      if (!read) continue;
      for (const descriptor of read.descriptor.operations) {
        if (!source.desiredOperations.includes(descriptor.jobOperation)) continue;
        const record = snapshot.record;
        if (jobSourceDestination(record.destination) !== descriptor.destination) continue;
        // A descriptor names a route. The accepted control contract additionally fixes the source address.
        const operation = snapshot.preview.manifest.operations.find((row) => row.id === descriptor.operationId)!;
        let controlApply: ReturnType<typeof controlApplySnapshot> | null = null;
        if (descriptor.jobOperation === 'apply' && jobSourceDestination(source.address) === descriptor.destination) {
          try {
            controlApply = controlApplySnapshot(snapshot, descriptor);
          } catch {
            /* Description alone is not verified. */
          }
        }
        let known = controlContract(descriptor) && jobSourceDestination(source.address) === descriptor.destination;
        if (known) {
          try {
            jobReadPublicSchema(operation);
          } catch {
            known = false;
          }
        }
        const anonymous =
          known &&
          record.accountId === 'control-public' &&
          operation.secrets.preflight.length === 0 &&
          operation.secrets.execute.length === 0;
        const rights = record.rights.filter(
          (right) =>
            right.connectionId === id &&
            right.revision === record.revision &&
            right.destination === record.destination &&
            right.operation === descriptor.operationId &&
            right.capability === descriptor.capability,
        );
        const allowed =
          rights.length > 0 &&
          rights.every(
            (right) => (right.mode === 'automatic' || (!!controlApply && right.mode === 'ask')) && right.allowedInputs?.length !== 0,
          );
        const identity: JobSourceOperationIdentity = {
          projectId,
          source: { id: source.id, version: source.version },
          connectionId: id,
          revision: record.revision,
          epoch: record.epoch,
          packageDigest: record.digest,
          configHash: record.configHash,
          policyEpoch: record.policyEpoch,
          trustEpoch: record.trustEpoch,
          destination: descriptor.destination,
          host: new URL(descriptor.destination).host,
          account: {
            providerId: descriptor.providerId,
            accountId: record.accountId,
            verification: {
              kind: controlApply ? 'verified' : 'anonymous',
              basis: controlApply?.basis ?? (anonymous ? 'host-control-public-v1' : 'unverified-descriptive-account'),
              evidenceRefs: controlApply ? [controlApply.evidenceRef] : [],
            },
          },
          operation: descriptor.jobOperation,
          operationId: descriptor.operationId,
          capability: descriptor.capability,
          access: descriptor.access,
          logicalSourceId: descriptor.logicalSourceId,
          streamId: descriptor.streamId,
          normalizerVersion: descriptor.normalizerVersion,
        };
        const optionId = hashJobValue({
          version: 1,
          identity,
          descriptorHash: read.hash,
          proofContractId: descriptor.proofContractId,
          members: snapshot.members,
          access: snapshot.access,
          policy: snapshot.policy,
          rights: record.rights,
          secretRefs: record.secretRefs,
          ...(controlApply ? { recipientIdentity: controlApply.recipientIdentity } : {}),
        });
        const state = controlApply
          ? !allowed
            ? 'needs_owner'
            : 'available'
          : !known || descriptor.access !== 'read'
            ? 'prepared'
            : !anonymous
              ? 'unavailable'
              : !allowed
                ? 'needs_owner'
                : 'available';
        result.push({
          root,
          descriptorHash: read.hash,
          descriptor,
          contour: known || controlApply ? 'control' : null,
          option: {
            optionId,
            operation: descriptor.jobOperation,
            identity,
            state,
            reason:
              controlApply && state === 'available'
                ? 'Локальный контроль откликов: только искусственные данные. Требуется отдельная явная проверка записи получателем.'
                : state === 'available'
                  ? 'Доступно проверочное чтение в контрольном контуре. Подтверждение требует результата страницы.'
                  : state === 'needs_owner'
                    ? 'Для чтения требуется разрешение операции в настройках подключения.'
                    : state === 'unavailable'
                      ? 'Каноническая анонимная учётная запись контрольного контура не подтверждена.'
                      : 'Описание установлено. Проверенный host-контракт этой операции или её контура пока недоступен.',
            manualStep: state === 'needs_owner' ? { kind: 'configure', message: 'Проверьте права операции в подключении.' } : null,
          },
        });
      }
    }
    return result;
  }
  async listSourceOptions(projectId: string, source: JobSourceRecord): Promise<JobSourceOptionsResult> {
    try {
      return { state: 'ready', options: this.candidates(projectId, source).map((row) => row.option) };
    } catch {
      return {
        state: 'unavailable',
        reason: 'Текущую область подключения нельзя подтвердить. Проверьте проект и подключение.',
        manualStep: null,
      };
    }
  }
  private selected(projectId: string, source: JobSourceRef, operation: JobSourceOperation, optionId: string) {
    const authority = this.ports.authority(projectId, { kind: 'selection', source, operation, optionId });
    const candidate = this.candidates(projectId, authority.source).find(
      (row) => row.option.optionId === optionId && row.option.operation === operation,
    );
    if (
      !candidate ||
      candidate.option.state !== 'available' ||
      !candidate.contour ||
      !same(candidate.option.identity, authority.selection.identity)
    )
      return unavailable();
    return candidate;
  }
  /** Private synchronous host assertion; never a source of renderer authority. */
  selectedApply(projectId: string, source: JobSourceRef, optionId: string) {
    const candidate = this.selected(projectId, source, 'apply', optionId);
    const snapshot = this.ports.adapters().jobSourceConnection(candidate.root, candidate.option.identity!.connectionId);
    controlApplySnapshot(snapshot, candidate.descriptor);
    return candidate;
  }
  private pins(projectId: string, source: JobSourceRef, candidate: Candidate): JobSourceReadPins {
    if (!candidate.contour) return unavailable();
    return {
      version: 1,
      projectId,
      source: { id: source.id, version: source.version },
      optionId: candidate.option.optionId,
      descriptorHash: candidate.descriptorHash,
      proofContractId: candidate.descriptor.proofContractId,
      contour: candidate.contour,
    };
  }
  /** Actual-turn read snapshot. Saved qualification is necessary but never substitutes for the current host evidence. */
  agentRead(
    projectId: string,
    source: JobSourceRef,
    operation: 'search' | 'read-recruiter-messages' | 'read-mail',
    optionId: string,
    receiptId: string,
    input?: Json,
  ) {
    const authority = this.ports.authority(projectId, { kind: 'qualified', source, operation, optionId, receiptId });
    const candidate = this.selected(projectId, source, operation, optionId);
    const identity = candidate.option.identity!;
    const kind = kindFor(operation)!;
    const pins = this.pins(projectId, source, candidate);
    const evidence = this.ports.evidence(candidate.root, pins, identity, kind);
    if (!evidence || !same(readReceipt(pins, identity, evidence), authority.qualification)) return unavailable();
    const snapshot = this.ports.adapters().jobSourceConnection(candidate.root, identity.connectionId);
    const manifestOperation = snapshot.preview.manifest.operations.find((row) => row.id === identity.operationId);
    if (!manifestOperation || manifestOperation.access !== 'read') return unavailable();
    const schema = jobReadPublicSchema(manifestOperation);
    const binding = {
      connectionId: identity.connectionId,
      revision: identity.revision,
      operation: identity.operationId,
      input: input === undefined ? {} : jobReadActualInput(manifestOperation, input),
    };
    return {
      root: candidate.root,
      identity,
      kind,
      schema,
      binding,
      authorityHash: hashJobValue({ source: authority.source, selection: authority.selection, qualification: authority.qualification }),
      connectionHash: hashJobValue({
        record: snapshot.record,
        members: snapshot.members,
        access: snapshot.access,
        policy: snapshot.policy,
      }),
    };
  }
  assertRead(projectPath: string, binding: HarnessAdapterBinding, scope: PageImport): void {
    const pins = parseJobSourceReadPins(scope.job?.qualification);
    const snapshot = this.ports.adapters().jobSourceConnection(projectPath, binding.connectionId);
    const descriptor = readJobSourceDescriptor(snapshot.preview)?.descriptor.operations.find(
      (row) => row.operationId === binding.operation,
    );
    if (!descriptor || snapshot.record.project !== pins.projectId) return unavailable();
    const candidate = this.selected(pins.projectId, pins.source, descriptor.jobOperation, pins.optionId);
    const identity = candidate.option.identity!;
    if (
      !same(pins, this.pins(pins.projectId, pins.source, candidate)) ||
      candidate.root !== projectPath ||
      scope.sourceId !== identity.logicalSourceId ||
      scope.accountId !== identity.account.accountId ||
      scope.streamId !== identity.streamId ||
      binding.connectionId !== identity.connectionId ||
      binding.revision !== identity.revision ||
      binding.operation !== identity.operationId ||
      binding.digest !== identity.packageDigest ||
      binding.configHash !== identity.configHash ||
      binding.accountId !== identity.account.accountId ||
      jobSourceDestination(binding.destination) !== identity.destination ||
      binding.epoch !== identity.epoch
    )
      return unavailable();
    const operation = snapshot.preview.manifest.operations.find((row) => row.id === binding.operation);
    if (!operation || !binding.input || typeof binding.input !== 'object' || Array.isArray(binding.input)) return unavailable();
    const publicInput = structuredClone(binding.input);
    delete publicInput.firstPageOfPass;
    if (!same(binding.input, jobReadActualInput(operation, publicInput))) return unavailable();
  }
  /** Introspection/draft only. The owner separately saves, grants and starts through existing 02 GUI. */
  prepareRead(projectId: string, source: JobSourceRef, optionId: string, input?: Json) {
    // The operation is derived from the exact selected current option, never a renderer capability assertion.
    let candidate: Candidate | undefined;
    for (const operation of ['search', 'read-recruiter-messages', 'read-mail'] as const) {
      try {
        candidate = this.selected(projectId, source, operation, optionId);
        break;
      } catch {
        /* No matching current selection. */
      }
    }
    if (!candidate) return unavailable();
    const identity = candidate.option.identity!;
    const snapshot = this.ports.adapters().jobSourceConnection(candidate.root, identity.connectionId);
    const operation = snapshot.preview.manifest.operations.find((row) => row.id === identity.operationId);
    if (!operation) return unavailable();
    const schema = jobReadPublicSchema(operation);
    if (input === undefined) return { state: 'input' as const, schema };
    const record = snapshot.record;
    const workflow = jobReadDraft(
      operation,
      identity,
      {
        connectionId: record.connectionId,
        revision: record.revision,
        operation: operation.id,
        input: {},
        digest: record.digest,
        configHash: record.configHash,
        accountId: record.accountId,
        destination: record.destination,
        epoch: record.epoch,
      },
      this.pins(projectId, source, candidate),
      input,
    );
    const stage = workflow.stages[0];
    if (stage.kind !== 'program') return unavailable();
    this.ports.adapters().backgroundProgram(candidate.root, stage.adapterCall!, stage.pageImport);
    return { state: 'draft' as const, projectPath: candidate.root, workflow };
  }
  async getQualifiedJobOperation(
    projectId: string,
    source: JobSourceRef,
    connectionId: string,
    operation: JobSourceOperation,
    optionId: string,
  ): Promise<JobSourceQualificationResult> {
    try {
      const candidate = this.selected(projectId, source, operation, optionId);
      const identity = candidate.option.identity!;
      const kind = kindFor(operation);
      if (operation === 'apply' && identity.connectionId === connectionId && this.ports.applyProof)
        return this.ports.applyProof(projectId, this.selectedApply(projectId, source, optionId));
      if (identity.connectionId !== connectionId || !kind) return unavailable();
      const pins = this.pins(projectId, source, candidate);
      const evidence = this.ports.evidence(candidate.root, pins, identity, kind);
      if (!evidence || !same(this.selected(projectId, source, operation, optionId), candidate)) return unavailable();
      return {
        state: 'qualified',
        receipt: readReceipt(pins, identity, evidence),
      };
    } catch {
      return {
        state: 'unavailable',
        reason: 'Точное успешное чтение с текущей областью источника и парной квитанцией ещё не подтверждено.',
        manualStep: null,
      };
    }
  }
  /** Explicit owner command only. View/refresh call getQualifiedJobOperation and never reach this effect port. */
  async qualifyJobOperation(
    projectId: string,
    source: JobSourceRef,
    connectionId: string,
    operation: JobSourceOperation,
    optionId: string,
  ): Promise<JobSourceQualificationResult> {
    if (operation !== 'apply') return this.getQualifiedJobOperation(projectId, source, connectionId, operation, optionId);
    try {
      const before = this.selectedApply(projectId, source, optionId);
      if (before.option.identity!.connectionId !== connectionId || !this.ports.qualifyApply) return unavailable();
      const result = await this.ports.qualifyApply(projectId, before);
      if (!same(this.selectedApply(projectId, source, optionId), before)) return unavailable();
      return result;
    } catch {
      return {
        state: 'unavailable',
        reason:
          'Контрольная запись не подтверждена. Проверьте прежнюю операцию и разрешения подключения; новая цель автоматически не создаётся.',
        manualStep: null,
      };
    }
  }
}
