import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  HarnessNavigation,
  type HarnessNavigationPorts,
  type HarnessNavigationRequest,
  type HarnessRendererRef,
} from './harness-navigation';

type Target = { label: string };
type ResolveHandler = (request: HarnessNavigationRequest, host: object) => Promise<Target>;
type DeliverHandler = (renderer: HarnessRendererRef, subscription: number, message: { nonce: number; target: Target }) => unknown;

function fixture() {
  let host: object | null = {};
  let renderer: HarnessRendererRef | null = null;
  let resolveHandler: ResolveHandler = async (request) => ({ label: request.requestId });
  let deliverHandler: DeliverHandler = () => undefined;
  const resolved: Array<{ request: HarnessNavigationRequest; host: object }> = [];
  const deliveries: Array<{ renderer: HarnessRendererRef; subscription: number; nonce: number; target: Target }> = [];
  const failures: string[] = [];
  const ports: HarnessNavigationPorts<Target> = {
    currentHost: () => host,
    currentRenderer: () => renderer,
    resolve: (request, requestHost) => {
      resolved.push({ request, host: requestHost });
      return resolveHandler(request, requestHost);
    },
    deliver: (ref, subscription, message) => {
      deliveries.push({ renderer: ref, subscription, nonce: message.nonce, target: message.target });
      return deliverHandler(ref, subscription, message);
    },
    failed: (code) => failures.push(code),
  };
  return {
    navigation: new HarnessNavigation(ports),
    resolved,
    deliveries,
    failures,
    setHost(value: object | null) {
      host = value;
    },
    setRenderer(value: HarnessRendererRef | null) {
      renderer = value;
    },
    setResolve(handler: ResolveHandler) {
      resolveHandler = handler;
    },
    setDeliver(handler: DeliverHandler) {
      deliverHandler = handler;
    },
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function drainMicrotasks() {
  for (let i = 0; i < 6; i++) await Promise.resolve();
}

const request = (requestId = 'participation-7:read.v2'): HarnessNavigationRequest => ({ requestId, requestVersion: 2 });
const renderer = (token: object = {}, epoch = 1): HarnessRendererRef => ({ token, epoch });

test('invalid request envelopes fail closed without resolving or delivering', () => {
  const f = fixture();
  const host = {};
  f.setHost(host);
  for (const invalid of [
    { requestId: 'two words', requestVersion: 1 },
    { requestId: 'x'.repeat(201), requestVersion: 1 },
    { requestId: 'valid-id', requestVersion: Number.MAX_SAFE_INTEGER + 1 },
    { requestId: 'valid-id', requestVersion: 1, extra: true },
  ]) {
    assert.equal(f.navigation.enqueue(invalid as HarnessNavigationRequest, host), false);
  }
  assert.equal(f.resolved.length, 0);
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.failures, Array(4).fill('REFERENCE_UNAVAILABLE'));
});

test('cold click waits for ready, snapshots the reference, delivers once, and clears only on exact consumed ACK', async () => {
  const f = fixture();
  const capturedHost = {};
  f.setHost(capturedHost);
  const intent = request();
  assert.equal(f.navigation.enqueue(intent, capturedHost), true);
  intent.requestId = 'mutated-after-enqueue';
  intent.requestVersion = 80;
  assert.equal(f.resolved.length, 0);

  const active = renderer({}, 3);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  await drainMicrotasks();
  assert.deepEqual(f.resolved, [{ request: request(), host: capturedHost }]);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].renderer.token, active.token);
  assert.equal(f.deliveries[0].renderer.epoch, active.epoch);
  assert.equal(f.deliveries[0].subscription, 1);
  assert.equal(f.deliveries[0].nonce, 1);

  f.navigation.ready(active, 1);
  f.navigation.consumed(active, 1, 0);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  f.navigation.consumed(active, 1, 1);
  f.navigation.ready(active, 1);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
});

test('late lookup from a replaced renderer epoch cannot publish to the old or new receiver', async () => {
  const f = fixture();
  const host = {};
  const oldRenderer = renderer({}, 1);
  const newRenderer = renderer({}, 2);
  const oldLookup = deferred<Target>();
  const newLookup = deferred<Target>();
  f.setResolve((_, __) => (f.resolved.length === 1 ? oldLookup.promise : newLookup.promise));
  f.setHost(host);
  f.setRenderer(oldRenderer);
  f.navigation.ready(oldRenderer, 4);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 1);
  f.navigation.consumed(oldRenderer, 4, 1);

  f.setRenderer(newRenderer);
  f.navigation.ready(newRenderer, 1);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 2);
  oldLookup.resolve({ label: 'old target' });
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 0);

  newLookup.resolve({ label: 'current target' });
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].renderer.token, newRenderer.token);
  assert.equal(f.deliveries[0].target.label, 'current target');
  assert.equal(f.deliveries[0].nonce, 1);
});

test('newer intent supersedes an unresolved lookup and late result for the old request is ignored', async () => {
  const f = fixture();
  const host = {};
  const oldLookup = deferred<Target>();
  const newLookup = deferred<Target>();
  f.setResolve((req) => (req.requestId === 'old-request' ? oldLookup.promise : newLookup.promise));
  const active = renderer({}, 1);
  f.setHost(host);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  f.navigation.enqueue(request('old-request'), host);
  f.navigation.enqueue(request('new-request'), host);
  await drainMicrotasks();

  oldLookup.resolve({ label: 'stale old' });
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 0);
  newLookup.resolve({ label: 'latest only' });
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].target.label, 'latest only');
  assert.equal(f.deliveries[0].nonce, 2);
});

test('host change discards captured intent and never adopts it into the new host', async () => {
  const f = fixture();
  const oldHost = {};
  const newHost = {};
  const active = renderer({}, 2);
  f.setHost(oldHost);
  assert.equal(f.navigation.enqueue(request(), oldHost), true);

  f.setHost(newHost);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 0);
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.failures, ['REFERENCE_UNAVAILABLE']);
  assert.equal(f.navigation.enqueue(request(), oldHost), false);

  assert.equal(f.navigation.enqueue(request('new-host-request'), newHost), true);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].target.label, 'new-host-request');

  const thirdHost = {};
  f.setHost(thirdHost);
  assert.equal(f.navigation.enqueue(request('next-host-request'), thirdHost), true);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 1);
  assert.equal(f.deliveries.length, 1);
  f.navigation.ready(active, 2);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[1].target.label, 'next-host-request');
});

test('stale readiness and ACKs cannot override a newer subscription; a new subscription revalidates the same nonce', async () => {
  const f = fixture();
  const host = {};
  const current = renderer({}, 4);
  const stale = renderer({}, 3);
  f.setHost(host);
  f.setRenderer(current);
  f.navigation.ready(current, 2);
  f.navigation.ready(current, 1);
  f.navigation.ready(stale, 99);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);

  f.navigation.unready(current, 1);
  f.navigation.consumed(current, 1, 1);
  f.navigation.ready(current, 2);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);

  f.navigation.ready(current, 3);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[0].nonce, f.deliveries[1].nonce);
  assert.equal(f.deliveries[1].subscription, 3);
  f.navigation.consumed(current, 2, 1);
  f.navigation.consumed(current, 3, 999);
  f.navigation.consumed(current, 3, 1);
  f.navigation.ready(current, 3);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 2);
});

test('unready retires its subscription; older and equal late ready events cannot revive it', async () => {
  const f = fixture();
  const host = {};
  const active = renderer({}, 10);
  f.setHost(host);
  f.setRenderer(active);
  f.navigation.ready(active, 3);
  f.navigation.unready(active, 3);
  f.navigation.ready(active, 2);
  f.navigation.ready(active, 3);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 0);
  assert.equal(f.deliveries.length, 0);

  f.navigation.ready(active, 4);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 1);
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].subscription, 4);
});

test('host refresh preserves a live subscription but cannot revive a retired one; new epoch opens a fresh scope', async () => {
  const f = fixture();
  const firstHost = {};
  const secondHost = {};
  const thirdHost = {};
  const active = renderer({}, 10);
  f.setHost(firstHost);
  f.setRenderer(active);
  f.navigation.ready(active, 3);
  f.setHost(secondHost);
  f.navigation.ready(active, 3);
  f.navigation.enqueue(request('live-listener'), secondHost);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].subscription, 3);

  f.navigation.unready(active, 3);
  f.setHost(thirdHost);
  f.navigation.ready(active, 3);
  f.navigation.enqueue(request('retired-listener'), thirdHost);
  await drainMicrotasks();
  assert.equal(f.resolved.length, 1);
  assert.equal(f.deliveries.length, 1);

  const nextEpoch = renderer(active.token, 11);
  f.setRenderer(nextEpoch);
  f.navigation.ready(nextEpoch, 1);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[1].subscription, 1);
  assert.equal(f.deliveries[1].target.label, 'retired-listener');
});

test('deliver failure keeps the intent, avoids same-subscription retry, and retries only after new readiness', async () => {
  const f = fixture();
  const host = {};
  const active = renderer({}, 1);
  let shouldThrow = true;
  f.setDeliver(() => {
    if (shouldThrow) throw new Error('private delivery failure');
  });
  f.setHost(host);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.deepEqual(f.failures, ['DELIVERY_FAILED']);

  shouldThrow = false;
  f.navigation.ready(active, 1);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  f.navigation.ready(active, 2);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[0].nonce, f.deliveries[1].nonce);
  f.navigation.consumed(active, 2, f.deliveries[1].nonce);
});

test('a rejected asynchronous delivery port is contained and still requires a later ACK', async () => {
  const f = fixture();
  const host = {};
  const active = renderer({}, 1);
  let rejectDelivery!: (error: unknown) => void;
  let first = true;
  f.setDeliver((() => {
    if (!first) return;
    first = false;
    return new Promise<void>((_, reject) => {
      rejectDelivery = reject;
    });
  }) as unknown as DeliverHandler);
  f.setHost(host);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  rejectDelivery(new Error('private asynchronous delivery diagnostic'));
  await drainMicrotasks();
  assert.deepEqual(f.failures, ['DELIVERY_FAILED']);
  assert.equal(f.deliveries.length, 1);

  f.navigation.ready(active, 1);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  f.navigation.ready(active, 2);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 2);
  assert.equal(f.deliveries[0].nonce, f.deliveries[1].nonce);
  f.navigation.consumed(active, 2, f.deliveries[1].nonce);
});

test('resolve rejection consumes only its still-current intent; late rejection cannot erase a newer one', async () => {
  const f = fixture();
  const host = {};
  const active = renderer({}, 1);
  const first = deferred<Target>();
  const second = deferred<Target>();
  f.setResolve((req) => (req.requestId === 'reject-this' ? first.promise : second.promise));
  f.setHost(host);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  f.navigation.enqueue(request('reject-this'), host);
  f.navigation.enqueue(request('keep-this'), host);
  first.reject(new Error('private resolver diagnostic'));
  await drainMicrotasks();
  assert.deepEqual(f.failures, []);
  second.resolve({ label: 'kept' });
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].target.label, 'kept');

  const f2 = fixture();
  const host2 = {};
  const active2 = renderer({}, 1);
  f2.setResolve(() => Promise.reject(new Error('private resolver diagnostic')));
  f2.setHost(host2);
  f2.setRenderer(active2);
  f2.navigation.ready(active2, 1);
  f2.navigation.enqueue(request('current-rejection'), host2);
  await drainMicrotasks();
  assert.deepEqual(f2.failures, ['REFERENCE_UNAVAILABLE']);
  assert.equal(f2.deliveries.length, 0);
});

test('resolve rejection during renderer replacement keeps the latest intent for the new epoch', async () => {
  const f = fixture();
  const host = {};
  const firstRenderer = renderer({}, 1);
  const nextRenderer = renderer({}, 2);
  const oldLookup = deferred<Target>();
  const nextLookup = deferred<Target>();
  f.setResolve((_, __) => (f.resolved.length === 1 ? oldLookup.promise : nextLookup.promise));
  f.setHost(host);
  f.setRenderer(firstRenderer);
  f.navigation.ready(firstRenderer, 1);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  f.setRenderer(nextRenderer);
  f.navigation.ready(nextRenderer, 1);
  await drainMicrotasks();

  oldLookup.reject(new Error('stale private resolver diagnostic'));
  await drainMicrotasks();
  assert.deepEqual(f.failures, []);
  nextLookup.resolve({ label: 'resolved for current renderer' });
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 1);
  assert.equal(f.deliveries[0].renderer.token, nextRenderer.token);
  assert.equal(f.deliveries[0].target.label, 'resolved for current renderer');
});

test('close while resolving prevents all late sends and ACKs', async () => {
  const f = fixture();
  const host = {};
  const active = renderer({}, 1);
  const lookup = deferred<Target>();
  f.setResolve(() => lookup.promise);
  f.setHost(host);
  f.setRenderer(active);
  f.navigation.ready(active, 1);
  f.navigation.enqueue(request(), host);
  await drainMicrotasks();
  f.navigation.close();
  lookup.resolve({ label: 'late result' });
  f.navigation.ready(active, 2);
  f.navigation.consumed(active, 1, 1);
  await drainMicrotasks();
  assert.equal(f.deliveries.length, 0);
  assert.deepEqual(f.failures, []);
});
