export type HarnessNavigationRequest = { requestId: string; requestVersion: number };

export type HarnessRendererRef = { token: object; epoch: number };

export interface HarnessNavigationPorts<T> {
  currentHost(): object | null;
  currentRenderer(): HarnessRendererRef | null;
  resolve(request: HarnessNavigationRequest, host: object): Promise<T>;
  deliver(renderer: HarnessRendererRef, subscription: number, message: { nonce: number; target: T }): void;
  failed?(code: 'REFERENCE_UNAVAILABLE' | 'DELIVERY_FAILED'): void;
}

interface Pending {
  request: HarnessNavigationRequest;
  host: object;
  nonce: number;
  attempts: WeakMap<object, Set<string>>;
  sent: WeakMap<object, Set<string>>;
}

interface ReadySlot {
  host: object;
  renderer: HarnessRendererRef;
  subscription: number;
}

const OPAQUE_REQUEST_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;

function snapshotRequest(value: unknown): HarnessNavigationRequest | null {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    if (Reflect.ownKeys(value).length !== 2 || !Object.hasOwn(value, 'requestId') || !Object.hasOwn(value, 'requestVersion')) return null;
    const requestId = (value as HarnessNavigationRequest).requestId;
    const requestVersion = (value as HarnessNavigationRequest).requestVersion;
    if (typeof requestId !== 'string' || !OPAQUE_REQUEST_ID.test(requestId) || !Number.isSafeInteger(requestVersion) || requestVersion < 1)
      return null;
    return { requestId, requestVersion };
  } catch {
    return null;
  }
}

function validRendererRef(value: unknown): value is HarnessRendererRef {
  try {
    if (!value || typeof value !== 'object') return false;
    const ref = value as HarnessRendererRef;
    return !!ref.token && typeof ref.token === 'object' && Number.isSafeInteger(ref.epoch) && ref.epoch >= 0;
  } catch {
    return false;
  }
}

function sameRenderer(left: HarnessRendererRef, right: HarnessRendererRef | null): boolean {
  return !!right && left.token === right.token && left.epoch === right.epoch;
}

function slotKey(slot: ReadySlot): string {
  return `${slot.renderer.epoch}:${slot.subscription}`;
}

/**
 * One in-memory latest-intent coordinator for main-process navigation.
 * The opaque target is resolved only against its captured host and delivered only to a ready renderer.
 */
export class HarnessNavigation<T> {
  private pending: Pending | null = null;
  private readySlot: ReadySlot | null = null;
  private readonly subscriptionWatermarks = new WeakMap<object, Map<number, number>>();
  private nonce = 0;
  private closed = false;

  constructor(private readonly ports: HarnessNavigationPorts<T>) {}

  enqueue(request: HarnessNavigationRequest, capturedHost: object): boolean {
    if (this.closed) return false;
    const snapshot = snapshotRequest(request);
    if (!snapshot) {
      this.report('REFERENCE_UNAVAILABLE');
      return false;
    }
    this.discardIfHostChanged();
    if (!capturedHost || typeof capturedHost !== 'object' || this.readHost() !== capturedHost) {
      this.report('REFERENCE_UNAVAILABLE');
      return false;
    }
    if (this.nonce >= Number.MAX_SAFE_INTEGER) {
      this.report('REFERENCE_UNAVAILABLE');
      return false;
    }

    const pending: Pending = {
      request: snapshot,
      host: capturedHost,
      nonce: ++this.nonce,
      attempts: new WeakMap(),
      sent: new WeakMap(),
    };
    this.pending = pending;
    this.flush(pending);
    return true;
  }

  ready(renderer: HarnessRendererRef, subscription: number): void {
    if (this.closed) return;
    this.discardIfHostChanged();
    if (!validRendererRef(renderer) || !Number.isSafeInteger(subscription) || subscription < 1) return;
    const host = this.readHost();
    if (!host || typeof host !== 'object') return;
    const snapshot = { host, renderer: { token: renderer.token, epoch: renderer.epoch }, subscription };
    if (!sameRenderer(snapshot.renderer, this.readRenderer())) return;

    const previous = this.readySlot;
    const epochs = this.subscriptionWatermarks.get(snapshot.renderer.token);
    const highest = epochs?.get(snapshot.renderer.epoch);
    if (highest !== undefined) {
      if (subscription < highest) return;
      if (subscription === highest) {
        const sameActiveSubscription =
          previous !== null && sameRenderer(previous.renderer, snapshot.renderer) && previous.subscription === subscription;
        if (!sameActiveSubscription || previous.host === snapshot.host) return;
      }
    }
    if (highest === undefined || subscription > highest) {
      const byEpoch = epochs ?? new Map<number, number>();
      byEpoch.set(snapshot.renderer.epoch, subscription);
      this.subscriptionWatermarks.set(snapshot.renderer.token, byEpoch);
    }
    this.readySlot = snapshot;
    if (this.pending) this.flush(this.pending);
  }

  unready(renderer: HarnessRendererRef, subscription: number): void {
    if (this.closed) return;
    this.discardIfHostChanged();
    const current = this.readySlot;
    if (!current || !validRendererRef(renderer) || !sameRenderer(current.renderer, renderer)) return;
    if (subscription !== current.subscription) return;
    this.readySlot = null;
  }

  consumed(renderer: HarnessRendererRef, subscription: number, nonce: number): void {
    if (this.closed) return;
    this.discardIfHostChanged();
    const pending = this.pending;
    const slot = this.readySlot;
    if (
      !pending ||
      !slot ||
      !validRendererRef(renderer) ||
      !sameRenderer(slot.renderer, renderer) ||
      !Number.isSafeInteger(subscription) ||
      subscription !== slot.subscription ||
      !Number.isSafeInteger(nonce) ||
      nonce !== pending.nonce ||
      pending.host !== slot.host ||
      !this.wasSent(pending, slot) ||
      !this.isCurrentSlot(slot)
    )
      return;
    this.pending = null;
  }

  close(): void {
    this.closed = true;
    this.pending = null;
    this.readySlot = null;
  }

  private flush(pending: Pending): void {
    if (this.closed || this.pending !== pending) return;
    if (this.discardIfHostChanged()) return;
    const slot = this.readySlot;
    if (!slot || !this.isCurrentSlot(slot) || this.wasAttempted(pending, slot)) return;
    this.markAttempted(pending, slot);
    void this.resolveAndDeliver(pending, slot);
  }

  private async resolveAndDeliver(pending: Pending, slot: ReadySlot): Promise<void> {
    let target: T;
    try {
      target = await this.ports.resolve({ ...pending.request }, pending.host);
    } catch {
      if (!this.isCurrentIntent(pending)) return;
      if (this.discardIfHostChanged()) return;
      if (!this.isCurrentSlot(slot)) return;
      this.pending = null;
      this.report('REFERENCE_UNAVAILABLE');
      return;
    }

    if (!this.isCurrentIntent(pending)) return;
    if (this.discardIfHostChanged()) return;
    if (!this.isCurrentSlot(slot)) return;

    try {
      this.markSent(pending, slot);
      const result = this.ports.deliver(slot.renderer, slot.subscription, { nonce: pending.nonce, target }) as unknown;
      if (result && (typeof result === 'object' || typeof result === 'function')) {
        const then = (result as { then?: unknown }).then;
        if (typeof then === 'function') {
          void Promise.resolve(result).catch(() => this.deliveryFailed(pending, slot));
        }
      }
    } catch {
      this.deliveryFailed(pending, slot);
    }
  }

  private deliveryFailed(pending: Pending, slot: ReadySlot): void {
    if (!this.isCurrentIntent(pending)) return;
    if (this.discardIfHostChanged()) return;
    if (!this.isCurrentSlot(slot)) return;
    this.report('DELIVERY_FAILED');
  }

  private isCurrentIntent(pending: Pending): boolean {
    return !this.closed && this.pending === pending;
  }

  private isCurrentSlot(slot: ReadySlot): boolean {
    const current = this.readySlot;
    return (
      !!current &&
      current.host === slot.host &&
      current.subscription === slot.subscription &&
      sameRenderer(current.renderer, slot.renderer) &&
      this.readHost() === slot.host &&
      sameRenderer(slot.renderer, this.readRenderer())
    );
  }

  private wasAttempted(pending: Pending, slot: ReadySlot): boolean {
    return pending.attempts.get(slot.renderer.token)?.has(slotKey(slot)) ?? false;
  }

  private markAttempted(pending: Pending, slot: ReadySlot): void {
    const attempts = pending.attempts.get(slot.renderer.token) ?? new Set<string>();
    attempts.add(slotKey(slot));
    pending.attempts.set(slot.renderer.token, attempts);
  }

  private wasSent(pending: Pending, slot: ReadySlot): boolean {
    return pending.sent.get(slot.renderer.token)?.has(slotKey(slot)) ?? false;
  }

  private markSent(pending: Pending, slot: ReadySlot): void {
    const sent = pending.sent.get(slot.renderer.token) ?? new Set<string>();
    sent.add(slotKey(slot));
    pending.sent.set(slot.renderer.token, sent);
  }

  private discardIfHostChanged(): boolean {
    const pending = this.pending;
    if (!pending || this.readHost() === pending.host) return false;
    this.pending = null;
    this.report('REFERENCE_UNAVAILABLE');
    return true;
  }

  private readHost(): object | null {
    try {
      return this.ports.currentHost();
    } catch {
      return null;
    }
  }

  private readRenderer(): HarnessRendererRef | null {
    try {
      const renderer = this.ports.currentRenderer();
      return validRendererRef(renderer) ? { token: renderer.token, epoch: renderer.epoch } : null;
    } catch {
      return null;
    }
  }

  private report(code: 'REFERENCE_UNAVAILABLE' | 'DELIVERY_FAILED'): void {
    try {
      this.ports.failed?.(code);
    } catch {
      // The coordinator never publishes raw callback failures.
    }
  }
}
