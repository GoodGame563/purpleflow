import type { NeedsParticipation, ParticipationChannel, ParticipationRequestRef, ParticipationStore } from '../model/background.js';
import type { HarnessNotificationConfig, HarnessNotificationStore } from '../background/notification-delivery.js';

export type HarnessNotificationEnvelope = {
  channel: Exclude<ParticipationChannel, 'center'>;
  connectionId: string | null;
  requestId: string;
  requestVersion: number;
  text: 'Harness: требуется ваше участие. Откройте центр запросов.';
};
export type HarnessNotificationTransport = {
  available(channel: Exclude<ParticipationChannel, 'center'>, connectionId: string | null): Promise<boolean>;
  /** delivered = channel acknowledgement, never proof that the owner saw or answered the request. */
  send(envelope: HarnessNotificationEnvelope): Promise<'delivered' | 'failed' | 'unknown'>;
};
const sameRef = (a: ParticipationRequestRef, b: ParticipationRequestRef) =>
  a.id === b.id && a.project === b.project && a.version === b.version && a.sourceSeq === b.sourceSeq && a.bindingDigest === b.bindingDigest;

/** Existing durable requests remain the sole source of truth. This class cannot answer or resume them. */
export class HarnessNotifications {
  constructor(
    private readonly requests: Pick<ParticipationStore, 'list'>,
    private readonly store: HarnessNotificationStore,
    private readonly transport: HarnessNotificationTransport,
    private readonly now: () => number = Date.now,
  ) {}

  view(project: string) {
    return {
      config: this.store.settings(project),
      requests: this.requests.list(project, this.now()),
      deliveries: this.store.list(project),
    };
  }

  configure(project: string, revision: number, config: Omit<HarnessNotificationConfig, 'revision'>) {
    return this.store.configure(project, revision, config);
  }

  /** Navigation validates the current exact reference; it does not reserve a decision. */
  open(ref: ParticipationRequestRef): NeedsParticipation {
    const request = this.requests.list(ref.project, this.now()).find((request) => sameRef(request.ref, ref));
    if (!request) throw new Error('Notification request changed; refresh the center');
    return request;
  }

  /** Explicit internal dispatcher/owner retry. Read, configuration, and navigation never call this method. */
  async deliver(ref: ParticipationRequestRef, channel: ParticipationChannel, retry = false): Promise<void> {
    const request = this.open(ref);
    if (request.state !== 'open') throw new Error('Notification request is no longer open');
    const config = this.store.settings(ref.project);
    const enabled = channel === 'center' ? config.center : channel === 'windows' ? config.windows : config.telegramEnabled;
    if (!enabled) {
      this.store.markUnavailable(ref, channel, 'disabled', config.revision, this.now());
      return;
    }
    const connectionId = channel === 'telegram' ? config.telegramConnectionId : null;
    let available = channel === 'center';
    if (channel !== 'center' && (channel !== 'telegram' || connectionId)) {
      try {
        available = await this.transport.available(channel, connectionId);
      } catch {
        available = false;
      }
    }
    if (!available) {
      this.store.markUnavailable(ref, channel, 'unconfigured', config.revision, this.now());
      return;
    }
    // Reserve rechecks generation, exact request version/state and configuration after the awaited availability check.
    const lease = this.store.reserve(ref, channel, config.revision, this.now(), retry);
    if (!lease) return;
    let outcome: 'delivered' | 'failed' | 'unknown' = 'delivered';
    if (channel !== 'center') {
      try {
        outcome = await this.transport.send({
          channel,
          connectionId,
          requestId: ref.id,
          requestVersion: ref.version,
          text: 'Harness: требуется ваше участие. Откройте центр запросов.',
        });
      } catch {
        // An exception cannot prove that the external channel did not accept the notification.
        outcome = 'unknown';
      }
    }
    this.store.settle(lease, outcome, this.now());
  }
}
export type HarnessNotificationView = ReturnType<HarnessNotifications['view']> & {
  /** Fixed profile diagnostic; affected run requests remain hidden until their source can be checked again. */
  projectionError?: 'PARTICIPATION_PROJECTION_UNAVAILABLE' | null;
};

/** Injectable GUI contract. The host still verifies the selected physical project and owner permissions. */
export interface HarnessNotificationsApi {
  getHarnessNotifications(project: string): Promise<HarnessNotificationView>;
  configureHarnessNotifications(
    project: string,
    revision: number,
    config: Omit<HarnessNotificationConfig, 'revision'>,
  ): Promise<HarnessNotificationConfig>;
  retryHarnessNotification(project: string, ref: ParticipationRequestRef, channel: ParticipationChannel): Promise<void>;
}
