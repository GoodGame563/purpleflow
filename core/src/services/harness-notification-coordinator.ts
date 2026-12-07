import type {
  HarnessNotificationConfig,
  HarnessNotificationDelivery,
  HarnessNotificationStore,
} from '../background/notification-delivery.js';
import type { NeedsParticipation, ParticipationChannel, ParticipationRequestRef, ParticipationStore } from '../model/background.js';
import { HarnessNotifications, type HarnessNotificationTransport, type HarnessNotificationView } from './harness-notifications.js';

export interface HarnessNotificationCoordinatorPorts {
  requests: Pick<ParticipationStore, 'list'>;
  store: HarnessNotificationStore;
  authority(project: string): { assertCurrent(): void };
  projects(): readonly string[];
  currentRequest(project: string, ref: ParticipationRequestRef, now: number): NeedsParticipation | null;
  currentDelivery(project: string, ref: ParticipationRequestRef, channel: ParticipationChannel): HarnessNotificationDelivery | null;
  transport(project: string, ref: ParticipationRequestRef): HarnessNotificationTransport;
  now?: () => number;
}
type Failure = 'NOTIFICATION_COORDINATOR_CLOSED' | 'NOTIFICATION_COORDINATOR_AUTHORITY' | 'NOTIFICATION_COORDINATOR_UNAVAILABLE';
class CoordinatorError extends Error {
  constructor(code: Failure) {
    super(code);
  }
}
/** Host-proven project denial only. Infrastructure failures must never be classified as this denial. */
export class HarnessNotificationAuthorityDenied extends Error {
  constructor() {
    super('NOTIFICATION_PROJECT_DENIED');
  }
}
class AuthorityDenied extends CoordinatorError {
  constructor() {
    super('NOTIFICATION_COORDINATOR_AUTHORITY');
  }
}
const authorityFailure = (error: unknown) => (error instanceof HarnessNotificationAuthorityDenied ? new AuthorityDenied() : safe(error));
const isThenable = (value: unknown) =>
  value !== null && (typeof value === 'object' || typeof value === 'function') && typeof (value as { then?: unknown }).then === 'function';
/** Only explicit successful current-state reads may identify a harmless pre-send admission race. */
class StaleAdmission extends CoordinatorError {
  constructor() {
    super('NOTIFICATION_COORDINATOR_UNAVAILABLE');
  }
}
const safe = (error: unknown) => (error instanceof CoordinatorError ? error : new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE'));
const channels: readonly ParticipationChannel[] = ['center', 'windows', 'telegram'];
const key = (project: string, ref: ParticipationRequestRef, channel: ParticipationChannel) =>
  JSON.stringify([project, ref.id, ref.version, ref.sourceSeq, ref.bindingDigest, channel]);
const sameRef = (a: ParticipationRequestRef, b: ParticipationRequestRef) =>
  a.project === b.project && a.id === b.id && a.version === b.version && a.sourceSeq === b.sourceSeq && a.bindingDigest === b.bindingDigest;

/** Internal dispatcher only. The caller owns the stores, protected transports and existing host timer. */
export class HarnessNotificationCoordinator {
  private readonly inFlight = new Map<string, Promise<void>>();
  private ticking?: Promise<void>;
  private closing = false;
  private drained?: Promise<void>;

  constructor(private readonly ports: HarnessNotificationCoordinatorPorts) {}

  private now(): number {
    const time = this.ports.now?.() ?? Date.now();
    if (!Number.isSafeInteger(time) || time < 0) throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
    return time;
  }
  private assertAccepting(): void {
    if (this.closing) throw new CoordinatorError('NOTIFICATION_COORDINATOR_CLOSED');
  }

  private service(project: string, effect?: { ref: ParticipationRequestRef; channel?: ParticipationChannel }) {
    this.assertAccepting();
    let lease: ReturnType<HarnessNotificationCoordinatorPorts['authority']>;
    try {
      lease = this.ports.authority(project);
      if (isThenable(lease) || !lease || typeof lease.assertCurrent !== 'function') {
        void Promise.resolve(lease).catch(() => undefined);
        throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
      }
    } catch (error) {
      throw authorityFailure(error);
    }
    const authority = () => {
      try {
        const result: unknown = lease.assertCurrent();
        if (result !== undefined) {
          // A void callback may still return an asynchronous/boolean value at runtime. Never await it as permission.
          void Promise.resolve(result).catch(() => undefined);
          throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
        }
      } catch (error) {
        throw authorityFailure(error);
      }
    };
    const admit = () => {
      this.assertAccepting();
      authority();
    };
    const scope = (selected: string) => {
      if (selected !== project) throw new CoordinatorError('NOTIFICATION_COORDINATOR_AUTHORITY');
      admit();
    };
    admit();
    let possibleSend = false;
    let reserved: { ref: ParticipationRequestRef; revision: number } | undefined;
    let preSendFailure: CoordinatorError | undefined;
    let passedTransport: HarnessNotificationTransport | undefined;
    const transport = () => {
      if (!effect) throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
      return (passedTransport ??= this.ports.transport(project, { ...effect.ref }));
    };
    const currentRequest = (ref: ParticipationRequestRef, now: number) => {
      const request = this.ports.currentRequest(project, { ...ref }, now);
      if (request && !sameRef(request.ref, ref)) throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
      return request;
    };
    const admission = (ref: ParticipationRequestRef, revision: number, now: number) => {
      scope(ref.project);
      const config = this.ports.store.settings(project);
      authority();
      const request = currentRequest(ref, now);
      authority();
      if (config.revision !== revision || !request || request.state !== 'open') throw new StaleAdmission();
      admit();
    };
    const guardedStore: HarnessNotificationStore = {
      ...this.ports.store,
      settings: (selected) => {
        scope(selected);
        const value = this.ports.store.settings(selected);
        authority();
        return value;
      },
      list: (selected) => {
        scope(selected);
        let value: HarnessNotificationDelivery[];
        if (effect?.channel) {
          const delivery = this.ports.currentDelivery(project, { ...effect.ref }, effect.channel);
          if (delivery && (delivery.requestId !== effect.ref.id || delivery.channel !== effect.channel))
            throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
          value = delivery ? [delivery] : [];
        } else value = this.ports.store.list(selected);
        authority();
        return value;
      },
      configure: (selected, revision, config) => {
        scope(selected);
        const value = this.ports.store.configure(selected, revision, config);
        authority();
        return value;
      },
      markUnavailable: (ref, channel, state, revision, now) => {
        admission(ref, revision, now);
        this.ports.store.markUnavailable(ref, channel, state, revision, now);
        authority();
      },
      reserve: (ref, channel, revision, now, retry) => {
        admission(ref, revision, now); // Synchronous lease and current facts, immediately before native CAS.
        const lease = this.ports.store.reserve(ref, channel, revision, now, retry);
        if (lease) reserved = { ref: { ...ref }, revision };
        return lease;
      },
      settle: (ref, outcome, now) => {
        // Shutdown alone does not erase an acknowledgement. Revocation after a possible send must remain uncertain.
        try {
          authority();
        } catch {
          outcome = possibleSend ? 'unknown' : 'failed';
        }
        this.ports.store.settle(ref, outcome, now);
      },
    };
    const guardedTransport: HarnessNotificationTransport = {
      available: async (channel, connectionId) => {
        admit();
        let available: boolean;
        try {
          available = await transport().available(channel, connectionId);
        } catch {
          admit();
          return false;
        }
        admit(); // Includes close/revocation while availability was pending.
        return available === true;
      },
      send: async (envelope) => {
        // The native service catches send exceptions as unknown. Here no-send is known if admission already closed.
        try {
          if (!reserved) throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
          admission(reserved.ref, reserved.revision, this.now());
        } catch (error) {
          preSendFailure = safe(error);
          return 'failed';
        }
        possibleSend = true;
        const outcome = await transport().send(envelope);
        try {
          authority();
        } catch {
          return 'unknown';
        }
        return ['delivered', 'failed', 'unknown'].includes(outcome) ? outcome : 'unknown';
      },
    };
    const requests: Pick<ParticipationStore, 'list'> = {
      list: (selected, now) => {
        scope(selected);
        const request = effect ? currentRequest(effect.ref, now) : null;
        const value = effect ? (request ? [request] : []) : this.ports.requests.list(selected, now);
        authority();
        return value;
      },
    };
    return {
      service: new HarnessNotifications(requests, guardedStore, guardedTransport, () => this.now()),
      authority,
      complete: () => {
        authority();
        if (preSendFailure) throw preSendFailure;
      },
    };
  }

  private read<T>(project: string, work: (service: HarnessNotifications) => T, ref?: ParticipationRequestRef): T {
    try {
      const context = this.service(project, ref ? { ref: { ...ref } } : undefined),
        value = work(context.service);
      context.authority();
      return value;
    } catch (error) {
      throw safe(error);
    }
  }
  view(project: string): HarnessNotificationView {
    return this.read(project, (service) => service.view(project));
  }
  configure(project: string, revision: number, config: Omit<HarnessNotificationConfig, 'revision'>): HarnessNotificationConfig {
    return this.read(project, (service) => service.configure(project, revision, config));
  }
  open(project: string, ref: ParticipationRequestRef): NeedsParticipation {
    if (!ref || ref.project !== project) throw new CoordinatorError('NOTIFICATION_COORDINATOR_AUTHORITY');
    return this.read(project, (service) => service.open(ref), ref);
  }

  private dispatch(project: string, ref: ParticipationRequestRef, channel: ParticipationChannel, retry: boolean): Promise<void> {
    try {
      this.assertAccepting();
      if (!ref || ref.project !== project || !channels.includes(channel)) throw new CoordinatorError('NOTIFICATION_COORDINATOR_AUTHORITY');
      ref = { project: ref.project, id: ref.id, version: ref.version, sourceSeq: ref.sourceSeq, bindingDigest: ref.bindingDigest };
      // Every caller must prove its own lease, even when joining already admitted work.
      const context = this.service(project, { ref, channel });
      const identity = key(project, ref, channel),
        existing = this.inFlight.get(identity);
      if (existing) return existing;
      const task = Promise.resolve()
        .then(() => {
          this.assertAccepting();
          context.authority();
          const view = context.service.view(project),
            request = view.requests.find((row) => sameRef(row.ref, ref)),
            delivery = view.deliveries.find((row) => row.requestId === ref.id && row.channel === channel);
          if (!request || request.state !== 'open') throw new StaleAdmission();
          if (!delivery) throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
          if (['delivered', 'unknown', 'sending'].includes(delivery.state)) return;
          if (!retry && !this.eligibleState(delivery, view.config.revision)) return;
          return context.service.deliver(ref, channel, retry);
        })
        .then(() => context.complete())
        .catch((error) => {
          throw safe(error);
        })
        .finally(() => {
          if (this.inFlight.get(identity) === task) this.inFlight.delete(identity);
        });
      this.inFlight.set(identity, task);
      void task.catch(() => undefined);
      return task;
    } catch (error) {
      return Promise.reject(safe(error));
    }
  }
  retry(project: string, ref: ParticipationRequestRef, channel: ParticipationChannel): Promise<void> {
    return this.dispatch(project, ref, channel, true);
  }

  private eligibleState(delivery: HarnessNotificationView['deliveries'][number], revision: number): boolean {
    return (
      delivery.state === 'queued' ||
      ((delivery.state === 'disabled' || delivery.state === 'unconfigured') && delivery.configRevision !== revision)
    );
  }

  private eligible(project: string, view: HarnessNotificationView) {
    const requests = new Map(view.requests.filter((request) => request.state === 'open').map((request) => [request.ref.id, request]));
    return view.deliveries.flatMap((delivery) => {
      const request = requests.get(delivery.requestId);
      if (!request || this.inFlight.has(key(project, request.ref, delivery.channel))) return [];
      return this.eligibleState(delivery, view.config.revision) ? [{ ref: request.ref, channel: delivery.channel }] : [];
    });
  }
  nextDue(): number | null {
    if (this.closing || this.ticking) return null;
    try {
      for (const project of new Set(this.ports.projects())) {
        try {
          if (this.eligible(project, this.view(project)).length) return this.now();
        } catch (error) {
          if (!(error instanceof AuthorityDenied)) throw error;
        }
      }
      return null;
    } catch (error) {
      throw safe(error);
    }
  }
  tick(): Promise<void> {
    if (this.closing) return Promise.resolve();
    if (this.ticking) return this.ticking;
    const task = Promise.resolve()
      .then(async () => {
        if (this.closing) return;
        const work: Promise<void>[] = [],
          errors: unknown[] = [];
        try {
          for (const project of new Set(this.ports.projects())) {
            if (this.closing) break;
            try {
              for (const candidate of this.eligible(project, this.view(project)))
                work.push(this.dispatch(project, candidate.ref, candidate.channel, false));
            } catch (error) {
              errors.push(error);
            }
          }
        } catch (error) {
          errors.push(error);
        }
        for (const result of await Promise.allSettled(work)) if (result.status === 'rejected') errors.push(result.reason);
        if (
          errors.some(
            (error) =>
              !(
                error instanceof StaleAdmission ||
                error instanceof AuthorityDenied ||
                (this.closing && error instanceof CoordinatorError && error.message === 'NOTIFICATION_COORDINATOR_CLOSED')
              ),
          )
        )
          throw new CoordinatorError('NOTIFICATION_COORDINATOR_UNAVAILABLE');
      })
      .finally(() => {
        if (this.ticking === task) this.ticking = undefined;
      });
    this.ticking = task;
    void task.catch(() => undefined);
    return task;
  }
  close(): Promise<void> {
    this.closing = true;
    this.drained ??= Promise.allSettled([...this.inFlight.values(), ...(this.ticking ? [this.ticking] : [])]).then(() => undefined);
    return this.drained;
  }
}
