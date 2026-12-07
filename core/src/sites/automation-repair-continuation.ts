import { randomUUID } from 'node:crypto';
import type { RepairMandate, RepairPin, RepairReceipt, RepairTrust } from '../adapters/repair-trust.js';
import type {
  SiteRepairCheckpoint,
  SiteRepairCheckpointDraft,
  SiteRepairContinuationPorts,
  SiteRepairCycleBinding,
  SiteRepairCycleRef,
  SiteRepairPhase,
} from '../model/site-automation-repair.js';
import type { SiteRepairIncidents } from './automation-repair-incidents.js';
import { hashSiteTaskValue, siteTaskFail as fail, siteTaskId, siteTaskObject } from './automation-task-plan.js';
import { ownSiteRepairCycleRef, ownSiteRepairRef, parseSiteRepairCheckpoint } from './automation-repair-values.js';

export type SiteRepairContinuationResult =
  | Readonly<{ state: 'unknown' | 'unavailable' | 'held' | 'blocked'; checkpoint: SiteRepairCheckpoint | null }>
  | Readonly<{ state: 'active' | 'rolled-back'; checkpoint: SiteRepairCheckpoint; head: Readonly<RepairPin> }>;
const same = (a: unknown, b: unknown) => hashSiteTaskValue(a) === hashSiteTaskValue(b);
const samePin = (a: Readonly<RepairPin>, b: Readonly<RepairPin>) =>
  a.revision === b.revision &&
  a.digest === b.digest &&
  a.manifestHash === b.manifestHash &&
  a.runtimeHash === b.runtimeHash &&
  a.gitSha === b.gitSha;
/** Durable cycle references/progress only. Trust receipts and the existing operation journal remain authoritative. */
export class SiteRepairContinuation {
  constructor(private readonly ports: { store: SiteRepairIncidents; trust?: RepairTrust; host?: SiteRepairContinuationPorts }) {}
  private guard(
    binding: SiteRepairCycleBinding,
    checkpoint: SiteRepairCheckpoint,
    mandate: RepairMandate,
    host: SiteRepairContinuationPorts,
  ): void {
    const before = this.ports.store.readCycle(binding.projectId, binding.key);
    if (!same(before.binding, binding)) fail('STALE');
    try {
      const result: unknown = host.assertCurrent(binding, checkpoint, structuredClone(mandate));
      if (result !== undefined) {
        void Promise.resolve(result).catch(() => undefined);
        fail('ACCESS');
      }
    } catch {
      fail('ACCESS');
    }
    if (!same(this.ports.store.readCycle(binding.projectId, binding.key).binding, binding)) fail('STALE');
  }
  private mandate(
    binding: SiteRepairCycleBinding,
    checkpoint: SiteRepairCheckpoint,
    value: RepairMandate | null,
    terminal?: RepairReceipt,
  ): RepairMandate {
    if (!value) return fail('ACCESS');
    const mandate = structuredClone(value),
      ref = checkpoint.repairRef;
    if (
      mandate.id !== ref.mandateId ||
      mandate.bounds.project !== binding.projectId ||
      mandate.bounds.automationId !== binding.automationId ||
      mandate.bounds.connectionId !== binding.connectionId ||
      hashSiteTaskValue(mandate.bounds) !== checkpoint.boundsHash
    )
      return fail('STALE');
    const ended = terminal?.state === 'active' || terminal?.state === 'rolled-back';
    const head = ended && terminal.state === 'active' ? ref.candidate : ref.base;
    if (mandate.seq !== ref.seq + (ended ? 1 : 0) || !samePin(mandate.head, head)) return fail('STALE');
    return mandate;
  }
  private receipt(checkpoint: SiteRepairCheckpoint, value: unknown): RepairReceipt {
    const copied = structuredClone(value),
      optional = ['probeId', 'probeResult'].filter((key) => copied && typeof copied === 'object' && Object.hasOwn(copied, key));
    const raw = siteTaskObject(copied, ['id', 'ref', 'state', ...optional]);
    const ref = ownSiteRepairRef(raw.ref),
      state = raw.state;
    if (
      !same(ref, checkpoint.repairRef) ||
      !['probing', 'active', 'rolled-back', 'blocked'].includes(state as string) ||
      (checkpoint.receiptId !== null && raw.id !== checkpoint.receiptId)
    )
      return fail('STALE');
    if (
      (state === 'active' || state === 'rolled-back') &&
      (raw.probeId !== checkpoint.probeId || raw.probeResult !== (state === 'active' ? 'passed' : 'failed'))
    )
      return fail('STALE');
    return {
      id: siteTaskId(raw.id),
      ref,
      state: state as RepairReceipt['state'],
      ...(raw.probeId === undefined ? {} : { probeId: siteTaskId(raw.probeId) }),
      ...(raw.probeResult === undefined ? {} : { probeResult: raw.probeResult as 'passed' | 'failed' }),
    };
  }
  async resume(projectId: string, value: SiteRepairCycleRef): Promise<SiteRepairContinuationResult> {
    const host = this.ports.host,
      trust = this.ports.trust;
    if (!host || !trust) return { state: 'unavailable', checkpoint: null };
    try {
      const project = siteTaskId(projectId),
        key = ownSiteRepairCycleRef(value);
      const initial = this.ports.store.readCycle(project, key),
        binding = initial.binding;
      let checkpoint = initial.checkpoint;
      if (!checkpoint) {
        if (binding.terminal?.outcome.kind !== 'verified-package') return { state: 'held', checkpoint: null };
        const answer: unknown = await host.inspect(binding);
        const state = answer && typeof answer === 'object' ? (answer as Record<string, unknown>).state : null;
        const inspected = siteTaskObject(answer, state === 'ready' ? ['state', 'ref'] : ['state']);
        if (inspected.state === 'unknown' || inspected.state === 'unavailable') return { state: inspected.state, checkpoint: null };
        if (inspected.state !== 'ready') return fail('INVALID');
        const ref = ownSiteRepairRef(inspected.ref);
        const current = await trust.current(ref.mandateId);
        if (!current) return { state: 'unknown', checkpoint: null };
        const draft: SiteRepairCheckpointDraft = {
          bindingHash: hashSiteTaskValue(binding),
          boundsHash: hashSiteTaskValue(current.bounds),
          repairRef: ref,
          probeId: randomUUID(),
          phase: 'prepared',
          receiptId: null,
        };
        const proposed = parseSiteRepairCheckpoint({ ...draft, version: 1, revision: 1 }, binding);
        const mandate = this.mandate(binding, proposed, current);
        this.guard(binding, proposed, mandate, host);
        // A concurrent preparer may already have saved the only immutable ref/probeId.
        const saved = this.ports.store.readCycle(project, key).checkpoint;
        checkpoint =
          saved ?? this.ports.store.checkpoint(project, key, 0, draft, () => this.guard(binding, proposed, mandate, host)).checkpoint;
      }
      let receiptValue = await trust.lookup(key.incidentId, key.cycle);
      let receipt = receiptValue ? this.receipt(checkpoint, receiptValue) : null;
      let mandate = this.mandate(binding, checkpoint, await trust.current(checkpoint.repairRef.mandateId), receipt ?? undefined);
      this.guard(binding, checkpoint, mandate, host);
      const advance = (phase: SiteRepairPhase, receiptId: string | null) =>
        this.ports.store.checkpoint(project, key, checkpoint!.revision, { ...checkpoint!, phase, receiptId }, () =>
          this.guard(binding, checkpoint!, mandate, host),
        );
      if (!receipt) {
        if (checkpoint.phase !== 'prepared') return { state: 'held', checkpoint };
        const issued = advance('activate-issued', null);
        checkpoint = issued.checkpoint;
        if (!issued.changed) return { state: 'held', checkpoint };
        this.guard(binding, checkpoint, mandate, host);
        receiptValue = await trust.activate(structuredClone(checkpoint.repairRef));
        receipt = this.receipt(checkpoint, receiptValue);
        mandate = this.mandate(binding, checkpoint, await trust.current(checkpoint.repairRef.mandateId), receipt);
        this.guard(binding, checkpoint, mandate, host);
      }
      if (receipt.state === 'blocked') return { state: 'blocked', checkpoint };
      if (receipt.state === 'probing') {
        if (checkpoint.phase === 'prepared' || checkpoint.phase === 'activate-issued')
          checkpoint = advance('probe-ready', receipt.id).checkpoint;
        if (checkpoint.phase === 'probe-ready') {
          const issued = advance('probe-issued', receipt.id);
          checkpoint = issued.checkpoint;
          if (!issued.changed) return { state: 'held', checkpoint };
          this.guard(binding, checkpoint, mandate, host);
          receipt = this.receipt(checkpoint, await trust.finish(receipt.id, checkpoint.probeId));
        } else {
          if (checkpoint.phase !== 'probe-issued' || !host.finishRecorded) return { state: 'held', checkpoint };
          this.guard(binding, checkpoint, mandate, host);
          const answer = await host.finishRecorded(binding, checkpoint, structuredClone(receipt));
          const recovered =
            answer.state === 'receipt'
              ? { state: 'receipt' as const, receipt: this.receipt(checkpoint, answer.receipt) }
              : { state: 'held' as const };
          // A recovery host may only use an exact cached terminal journal result, never recipient I/O.
          mandate = this.mandate(
            binding,
            checkpoint,
            await trust.current(checkpoint.repairRef.mandateId),
            recovered.state === 'receipt' ? recovered.receipt : receipt,
          );
          this.guard(binding, checkpoint, mandate, host);
          if (recovered.state === 'held') return { state: 'held', checkpoint };
          receipt = this.receipt(checkpoint, recovered.receipt);
        }
      }
      mandate = this.mandate(binding, checkpoint, await trust.current(checkpoint.repairRef.mandateId), receipt);
      this.guard(binding, checkpoint, mandate, host);
      if (receipt.state === 'blocked') return { state: 'blocked', checkpoint };
      if (receipt.state !== 'active' && receipt.state !== 'rolled-back') return { state: 'held', checkpoint };
      checkpoint = advance('settled', receipt.id).checkpoint;
      this.guard(binding, checkpoint, mandate, host);
      return { state: receipt.state, checkpoint, head: Object.freeze({ ...mandate.head }) };
    } catch {
      return { state: 'unknown', checkpoint: null };
    }
  }
}
