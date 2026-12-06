import type { AdapterCall, AdapterContext, AdapterOperationRow, Json } from '../model/adapters.js';
import type { AdapterControlProbe } from '../adapters/control-probe.js';
import type { AdapterServicePorts } from '../adapters/service.js';
import type {
  JobSourceQualificationResult,
  JobSourceRecord,
  JobSourceRef,
  JobSourceQualificationReceipt,
} from '../model/job-search-source-workspace.js';
import type { JobSourceAuthority, JobSourceAuthorityRequest } from '../model/job-search-source-authority.js';
import type { JobApplicationPort, JobApplicationOption, JobPreparedApplication } from '../model/job-search-applications.js';
import type { JobAnalysisVacancy, JobVacancyRef } from '../model/job-search-vacancy.js';
import type { JobSourceHost } from './job-source-host.js';
import type { ProgramAdapters } from './program-adapters.js';
import type { ProjectMembersService } from './project-members.js';
import { readJobSourceDescriptor } from './job-source-descriptor.js';
import {
  CONTROL_APPLY,
  controlApplySnapshot,
  controlApplicationTarget,
  controlUserVacancies,
  controlApplyMaterial,
} from './job-control-apply-contract.js';
import { hashJobValue } from './job-search-documents.js';
import { readControlApplyReceipt } from './job-control-recipient.js';

type Candidate = ReturnType<JobSourceHost['selectedApply']>;
const unavailable = (): never => {
  throw new Error('JOB_TARGET_UNAVAILABLE');
};
const same = (left: unknown, right: unknown) => hashJobValue(left) === hashJobValue(right);
const failed = (): JobSourceQualificationResult => ({
  state: 'unavailable',
  reason:
    'Контрольный отклик ещё не подтверждён точной операцией и независимой квитанцией локального получателя. Проверьте прежнюю операцию; повторная отправка автоматически не выполняется.',
  manualStep: null,
});
const probeInput: Json = Object.freeze({
  vacancy: Object.freeze({ id: CONTROL_APPLY.probeVacancy, version: 'control-probe-v1' }),
  resume: Object.freeze({ format: 'markdown', content: 'Synthetic Harness control qualification. No personal data.' }),
});

/** Local-control bootstrap only. No account/live inference from a config string or package output.
 * Getters only read. Explicit qualify uses the existing 05 policy, Ask, journal and native owner. */
export class JobControlApplyHost {
  constructor(
    private readonly ports: {
      members(): ProjectMembersService;
      adapters(): ProgramAdapters;
      sources(): JobSourceHost;
      /** Private Store seams, never getJobSearchWorkspace (which itself calls this port). */
      records?(projectId: string): Promise<readonly JobSourceRecord[]>;
      authority?(projectId: string, request: JobSourceAuthorityRequest): JobSourceAuthority;
      prepared?(
        projectId: string,
        request: { intent: string; bindingHash: string },
      ): Readonly<{
        fingerprint: string;
        bindingHash: string;
        option: Readonly<Omit<JobApplicationOption, 'title'>>;
        vacancy: Readonly<JobVacancyRef>;
        targetKey: string;
      }> | null;
      vacancy?(projectId: string, reference: JobVacancyRef): Promise<JobAnalysisVacancy>;
    },
  ) {}

  private root(projectId: string): string {
    const project = this.ports.members().getMembers(projectId);
    if (project.members.length !== 1) return unavailable();
    this.ports.members().verifyMember(project.members[0]);
    return project.members[0].root;
  }
  /** Existing journal rows belong to the stable project/owner context, not its current member count. */
  private historyRoot(projectId: string): string {
    try {
      const members = this.ports.members();
      const project = members.getMembers(projectId);
      if (!project.members.length) return unavailable();
      for (const member of project.members) members.verifyMember(member);
      return project.members[0].root;
    } catch {
      return unavailable();
    }
  }
  private ownerOperation(projectId: string, row: AdapterOperationRow): boolean {
    return (
      row.context.project === projectId &&
      row.context.source === 'owner' &&
      row.context.principalId === 'owner' &&
      Object.keys(row.context).sort().join(',') === 'principalId,project,source'
    );
  }
  private probe(candidate: Candidate) {
    const identity = candidate.option.identity!;
    const association: AdapterControlProbe = {
      version: 1,
      kind: 'job-control-apply',
      sourceId: identity.source.id,
      sourceVersion: identity.source.version,
      optionId: candidate.option.optionId,
      pinsHash: hashJobValue({ version: 1, identity, descriptorHash: candidate.descriptorHash, input: probeInput }),
    };
    const call: AdapterCall = {
      connectionId: identity.connectionId,
      revision: identity.revision,
      operation: identity.operationId,
      input: structuredClone(probeInput),
      intent: 'job-control-probe:' + hashJobValue(association),
    };
    return { association, call };
  }
  private current(projectId: string, candidate: Candidate): Candidate {
    const identity = candidate.option.identity!;
    const fresh = this.ports.sources().selectedApply(projectId, identity.source, candidate.option.optionId);
    if (!same(fresh, candidate) || fresh.root !== this.root(projectId)) return unavailable();
    return fresh;
  }
  readonly targets: NonNullable<AdapterServicePorts['jobTargets']> = {
    entry: (ctx, call, association) => {
      this.assertEntry(ctx, call, association);
    },
    resolve: (ctx, call, _connection, association) => {
      return this.assertEntry(ctx, call, association);
    },
    legacy: (record) => (record.packageId === CONTROL_APPLY.packageId ? 'unavailable' : null),
  };

  private assertEntry(ctx: AdapterContext, call: AdapterCall, association?: AdapterControlProbe): string | null {
    const project = this.ports.members().getMembers(ctx.project);
    if (!project.members.length) return unavailable();
    const snapshot = this.ports.adapters().jobSourceConnection(project.members[0].root, call.connectionId);
    const descriptor = readJobSourceDescriptor(snapshot.preview)?.descriptor.operations.find((row) => row.operationId === call.operation);
    const managed =
      snapshot.preview.manifest.id === CONTROL_APPLY.packageId ||
      (descriptor?.providerId === CONTROL_APPLY.providerId && descriptor.jobOperation === 'apply');
    if (!managed) {
      if (association) return unavailable();
      return null;
    }
    const root = this.root(ctx.project);
    if (ctx.source !== 'owner' || ctx.principalId !== 'owner' || !descriptor) return unavailable();
    controlApplySnapshot(snapshot, descriptor);
    if (!association) return this.assertApplication(ctx.project, call).target;
    const candidate = this.ports
      .sources()
      .selectedApply(ctx.project, { id: association.sourceId, version: association.sourceVersion }, association.optionId);
    const expected = this.probe(candidate);
    if (candidate.root !== root || !same(expected.association, association) || !same(expected.call, call)) return unavailable();
    return controlApplicationTarget(CONTROL_APPLY.probeVacancy);
  }

  private applicationOption(projectId: string, candidate: Candidate, receipt: JobSourceQualificationReceipt): JobApplicationOption {
    this.current(projectId, candidate);
    const identity = candidate.option.identity!;
    if (!same(receipt.identity, identity) || receipt.contour !== 'control') return unavailable();
    const snapshot = this.ports.adapters().jobSourceConnection(candidate.root, identity.connectionId);
    const rights = snapshot.record.rights.filter((row) => row.operation === identity.operationId && row.capability === identity.capability);
    if (!rights.length || rights.some((row) => row.mode === 'forbidden')) return unavailable();
    return {
      id: hashJobValue({ version: 1, optionId: candidate.option.optionId, receipt }),
      source: identity.source,
      title: 'Локальный контроль откликов — искусственные данные',
      connectionId: identity.connectionId,
      connectionRevision: identity.revision,
      connectionEpoch: identity.epoch,
      configHash: identity.configHash,
      packageDigest: identity.packageDigest,
      operation: identity.operationId,
      accountId: identity.account.accountId,
      destination: identity.destination,
      policyEpoch: identity.policyEpoch,
      trustEpoch: identity.trustEpoch,
      mode: rights.some((row) => row.mode === 'ask') ? 'ask' : 'automatic',
    };
  }
  private applicationChoice(projectId: string, candidate: Candidate) {
    const result = this.lookup(projectId, candidate);
    if (result.state !== 'qualified' || !this.ports.authority) return unavailable();
    const identity = candidate.option.identity!;
    this.ports.authority(projectId, {
      kind: 'qualified',
      source: identity.source,
      operation: 'apply',
      optionId: candidate.option.optionId,
      receiptId: result.receipt.id,
    });
    return { candidate, receipt: result.receipt, option: this.applicationOption(projectId, candidate, result.receipt) };
  }
  private projectTarget(projectId: string, vacancyId: string): string {
    return hashJobValue({ version: 1, kind: 'project-job-target', projectId, target: controlApplicationTarget(vacancyId) });
  }
  private vacancyReference(reference: JobVacancyRef): void {
    if (
      reference.sourceId !== 'harness-control-vacancies' ||
      reference.accountId !== 'control-public' ||
      !controlUserVacancies.includes(reference.id) ||
      typeof reference.version !== 'string' ||
      !reference.version
    )
      return unavailable();
  }
  private assertApplication(projectId: string, call: AdapterCall) {
    const binding = { connectionId: call.connectionId, revision: call.revision, operation: call.operation, input: call.input };
    const stored = this.ports.prepared?.(projectId, { intent: call.intent, bindingHash: hashJobValue(binding) });
    if (!stored || !this.ports.authority) return unavailable();
    const authority = this.ports.authority(projectId, {
      kind: 'prepared-application',
      intent: call.intent,
      fingerprint: stored.fingerprint,
      bindingHash: stored.bindingHash,
    });
    const candidate = this.ports.sources().selectedApply(projectId, authority.source, authority.selection.optionId);
    const choice = this.applicationChoice(projectId, candidate);
    const { title: _title, ...option } = choice.option;
    const input = call.input as { vacancy?: unknown };
    this.vacancyReference(stored.vacancy);
    if (
      !same(option, stored.option) ||
      !same(input.vacancy, { id: stored.vacancy.id, version: stored.vacancy.version }) ||
      stored.targetKey !== this.projectTarget(projectId, stored.vacancy.id) ||
      !authority.prepared ||
      authority.prepared.optionId !== choice.option.id ||
      authority.prepared.targetKey !== stored.targetKey
    )
      return unavailable();
    return { stored, choice, target: controlApplicationTarget(stored.vacancy.id) };
  }
  private async choices(projectId: string) {
    if (!this.ports.records) return unavailable();
    const records = await this.ports.records(projectId);
    const choices: ReturnType<JobControlApplyHost['applicationChoice']>[] = [];
    for (const source of records) {
      if (!source.desiredOperations.includes('apply')) continue;
      const catalog = await this.ports.sources().listSourceOptions(projectId, source);
      if (catalog.state !== 'ready') return unavailable();
      for (const option of catalog.options) {
        if (option.operation !== 'apply' || option.state !== 'available') continue;
        try {
          choices.push(this.applicationChoice(projectId, this.ports.sources().selectedApply(projectId, source, option.optionId)));
        } catch {
          /* No current stored qualification: no application option. */
        }
      }
    }
    for (const choice of choices) this.current(projectId, choice.candidate);
    return choices;
  }
  private async chosen(projectId: string, source: JobSourceRef, optionId: string) {
    const choices = (await this.choices(projectId)).filter((row) => same(row.option.source, source) && row.option.id === optionId);
    if (choices.length !== 1) return unavailable();
    return this.applicationChoice(projectId, choices[0].candidate);
  }
  readonly applications: JobApplicationPort = {
    listOptions: async (projectId) => (await this.choices(projectId)).map((row) => row.option),
    bind: async (projectId, selected) => {
      const choice = await this.chosen(projectId, selected.source, selected.optionId);
      this.vacancyReference(selected.vacancy.reference);
      if (!this.ports.vacancy) return unavailable();
      const vacancy = await this.ports.vacancy(projectId, selected.vacancy.reference);
      if (!same(vacancy, selected.vacancy)) return unavailable();
      const fresh = this.applicationChoice(projectId, choice.candidate);
      const binding = {
        connectionId: fresh.option.connectionId,
        revision: fresh.option.connectionRevision,
        operation: fresh.option.operation,
        input: {
          vacancy: { id: vacancy.reference.id, version: vacancy.reference.version },
          resume: controlApplyMaterial(selected.resume),
          ...(selected.letter ? { letter: controlApplyMaterial(selected.letter) } : {}),
        },
      };
      return { option: fresh.option, binding, targetKey: this.projectTarget(projectId, vacancy.reference.id) };
    },
    submit: async (projectId, prepared: JobPreparedApplication) => {
      const call = { ...prepared.binding, intent: prepared.intent };
      const current = this.assertApplication(projectId, call);
      if (
        current.stored.fingerprint !== prepared.fingerprint ||
        current.stored.bindingHash !== prepared.bindingHash ||
        current.stored.targetKey !== prepared.targetKey ||
        !same(current.stored.vacancy, prepared.vacancy.reference)
      )
        return unavailable();
      return this.ports.adapters().submit(current.choice.candidate.root, call);
    },
    listOperations: async (projectId, intents) => {
      const rows = await this.ports.adapters().history(this.historyRoot(projectId));
      this.historyRoot(projectId);
      return rows.filter((row) => this.ownerOperation(projectId, row) && intents.includes(row.call.intent));
    },
    act: async (projectId, key, seq, action) => {
      const initialRoot = action === 'approve' ? this.root(projectId) : this.historyRoot(projectId);
      const rows = await this.ports.adapters().history(initialRoot);
      const root = action === 'approve' ? this.root(projectId) : this.historyRoot(projectId);
      const matches = rows.filter((row) => row.key === key && this.ownerOperation(projectId, row));
      const row = matches.length === 1 ? matches[0] : null;
      if (
        !row ||
        !this.ports.prepared?.(projectId, {
          intent: row.call.intent,
          bindingHash: hashJobValue({
            connectionId: row.call.connectionId,
            revision: row.call.revision,
            operation: row.call.operation,
            input: row.call.input,
          }),
        })
      )
        return unavailable();
      if (action === 'approve') this.assertApplication(projectId, row.call);
      return this.ports.adapters().action(root, key, seq, action);
    },
  };

  lookup(projectId: string, candidate: Candidate): JobSourceQualificationResult {
    try {
      candidate = this.current(projectId, candidate);
      const { association, call } = this.probe(candidate);
      const proof = this.ports.adapters().readNativeWriteProof(candidate.root, call.intent);
      if (
        !proof ||
        !proof.quiet ||
        !proof.certain ||
        proof.issuedCount !== 1 ||
        !proof.executedRef ||
        !proof.executedAt ||
        proof.localStop !== 'verified' ||
        proof.row.state !== 'succeeded' ||
        !same(proof.controlProbe, association) ||
        !same(proof.row.call, call) ||
        proof.digest !== CONTROL_APPLY.packageDigest ||
        proof.inputHash !== hashJobValue(call.input) ||
        proof.destination !== CONTROL_APPLY.destination ||
        !same(proof.config, { recipientRoot: CONTROL_APPLY.recipientRoot })
      )
        return failed();
      const ack = readControlApplyReceipt(CONTROL_APPLY.recipientRoot, proof.row.key, proof.inputHash, {
        id: CONTROL_APPLY.probeVacancy,
        version: 'control-probe-v1',
      });
      if (ack.keyAttempts !== 1 || ack.targetAttempts !== 1 || ack.committedAttempts !== 1 || proof.row.externalId !== ack.externalId)
        return failed();
      if (!same(proof.row.output, { applicationId: ack.externalId, vacancyId: CONTROL_APPLY.probeVacancy, inputDigest: proof.inputHash }))
        return failed();
      this.current(projectId, candidate);
      const identity = candidate.option.identity!;
      const id = hashJobValue({
        version: 1,
        association,
        key: proof.row.key,
        ref: proof.executedRef,
        at: proof.executedAt,
        ack: ack.ackDigest,
      });
      return {
        state: 'qualified',
        receipt: {
          id,
          identity,
          contour: 'control',
          checkedAt: proof.executedAt,
          evidenceRefs: [
            `adapter:${proof.row.key}`,
            `native:${proof.executedRef.attemptId}:${proof.executedRef.ownerId}`,
            `control-ack:${ack.ackDigest}`,
            `control-fixture:${CONTROL_APPLY.packageDigest}`,
          ],
        },
      };
    } catch {
      return failed();
    }
  }
  async qualify(projectId: string, candidate: Candidate): Promise<JobSourceQualificationResult> {
    candidate = this.current(projectId, candidate);
    const existing = this.lookup(projectId, candidate);
    if (existing.state === 'qualified') return existing;
    const { association, call } = this.probe(candidate);
    // Idempotent old intent returns its original Ask/unknown/result. This never reconciles or retries.
    const operation = await this.ports.adapters().submitControlProbe(candidate.root, call, association);
    this.current(projectId, candidate);
    if (operation.state === 'ask')
      return {
        state: 'unavailable',
        reason: 'Локальная контрольная проба ожидает разового согласия в истории выбранного подключения. Запись ещё не подтверждена.',
        manualStep: {
          kind: 'consent',
          message: 'Откройте подключение и рассмотрите сохранённую контрольную операцию. Обновление источника не отправляет её повторно.',
        },
      };
    return this.lookup(projectId, candidate);
  }
}
