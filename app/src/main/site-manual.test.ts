import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import vm from 'node:vm';
import test from 'node:test';
import ts from 'typescript';
import type { SiteManualGrant, SiteManualFinishResult, SiteManualOpenResult } from './site-manual';

type Details = { url: string; method: string; resourceType: string; webContentsId?: number; initiatorOrigin?: string };
type Listener = (details: Details, done: (result: { cancel: boolean }) => void) => void;
interface Host {
  open(grant: SiteManualGrant): Promise<SiteManualOpenResult>;
  finish(grant: SiteManualGrant): Promise<SiteManualFinishResult>;
  invalidate(ref: SiteManualGrant['ref'], generation: string): void;
  close(): void;
}
const require = createRequire(import.meta.url);
function fixture() {
  const sessions = new Map<string, FakeSession>();
  const windows: FakeWindow[] = [];
  const guarded = new Set<string>();
  const authority = new Map<string, string>();
  let allowed = true,
    nextId = 0;
  let loadGate: (() => Promise<void>) | null = null;
  let fetchGate: (() => Promise<void>) | null = null;
  let responsePatch: Record<string, unknown> = {};
  let networkGuardThrows = false;
  const key = (grant: SiteManualGrant) => JSON.stringify([grant.projectId, grant.ref.automationId, grant.ref.checkpointId]);
  class FakeSession {
    account: string | null = null;
    cookie = '';
    listener: Listener | null = null;
    fetches = 0;
    webRequest = {
      onBeforeRequest: (_filter: unknown, listener: Listener) => {
        if (networkGuardThrows) throw new Error('network guard unavailable');
        this.listener = listener;
      },
    };
    constructor(readonly partition: string) {}
    permits(details: Details): boolean {
      let cancel = true;
      this.listener?.(details, (result) => {
        cancel = result.cancel;
      });
      return !cancel;
    }
    async fetch(url: string, init: RequestInit) {
      assert.equal(
        windows.some((win) => win.partition === this.partition && !win.isDestroyed()),
        false,
        'manual input must end before verifier network',
      );
      assert.equal(this.permits({ url, method: 'POST', resourceType: 'xhr', webContentsId: -1 }), true);
      assert.equal(init.credentials, 'include');
      assert.equal(init.redirect, 'error');
      this.fetches++;
      if (fetchGate) await fetchGate();
      const { challenge } = JSON.parse(String(init.body));
      const response = new Response(
        JSON.stringify({ state: 'verified', challenge, accountRef: this.account, proofId: 'control-proof-0000000001', ...responsePatch }),
        { headers: { 'content-type': 'application/json' } },
      );
      assert.equal(response.url, '', 'Electron Session.fetch constructs Response without a URL');
      return response;
    }
  }
  const fromPartition = (partition: string): FakeSession => {
    let ses = sessions.get(partition);
    if (!ses) {
      ses = new FakeSession(partition);
      sessions.set(partition, ses);
    }
    return ses;
  };
  class FakeContents extends EventEmitter {
    readonly id = ++nextId;
    destroyed = false;
    url = '';
    loading = false;
    popup?: () => { action: string };
    constructor(public session: FakeSession) {
      super();
    }
    setWindowOpenHandler(handler: () => { action: string }) {
      this.popup = handler;
    }
    getURL() {
      return this.url;
    }
    isDestroyed() {
      return this.destroyed;
    }
    isLoadingMainFrame() {
      return this.loading;
    }
    stop() {}
  }
  class FakeWindow extends EventEmitter {
    readonly webContents: FakeContents;
    readonly partition: string;
    destroyed = false;
    focuses = 0;
    constructor(readonly options: { webPreferences: Record<string, unknown> }) {
      super();
      this.partition = String(options.webPreferences.partition);
      assert.equal(guarded.has(this.partition), true, 'session guard must precede window construction/load');
      this.webContents = new FakeContents(fromPartition(this.partition));
      windows.push(this);
    }
    async loadURL(url: string) {
      if (loadGate) await loadGate();
      assert.equal(
        this.webContents.session.permits({ url, method: 'GET', resourceType: 'mainFrame', webContentsId: this.webContents.id }),
        true,
      );
      this.webContents.url = this.webContents.session.account ? new URL('/manual/complete', url).href : url;
    }
    isDestroyed() {
      return this.destroyed;
    }
    destroy() {
      this.destroyed = true;
      this.webContents.destroyed = true;
      this.emit('closed');
    }
    focus() {
      this.focuses++;
    }
  }
  const exports: { SiteManualSessions?: new (ports: unknown) => Host } = {};
  const source = ts.transpileModule(fs.readFileSync(new URL('./site-manual.ts', import.meta.url), 'utf8'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
  }).outputText;
  vm.runInNewContext(source, {
    exports,
    require: (id: string) => (id === 'electron' ? { BrowserWindow: FakeWindow, session: { fromPartition } } : require(id)),
    URL,
    Buffer,
    AbortController,
    AbortSignal,
    TextDecoder,
    Promise,
    Map,
    Set,
    WeakSet,
    Object,
    JSON,
  });
  const grant = (): SiteManualGrant => ({
    ref: { automationId: 'automation-a', checkpointId: 'checkpoint-a', expectedRevision: 1 },
    generation: 'window-generation-1',
    profileId: 'profile-a',
    projectId: 'project-a',
    connectionId: 'connection-a',
    verifiedAccountRef: 'synthetic-account-a',
    authBindingGeneration: 1,
    packageDigest: 'a'.repeat(64),
    scriptDigest: 'b'.repeat(64),
    providerId: 'harness-local-control-v1',
    origin: 'http://127.0.0.1:41235',
    controlChallenge: 'control-challenge-00000001',
    initialRoute: '/manual/login',
  });
  const authorise = (value: SiteManualGrant) => authority.set(key(value), JSON.stringify(value));
  const makeHost = (guardOverride?: (value: SiteManualGrant) => unknown) =>
    new exports.SiteManualSessions!({
      profileId: 'profile-a',
      guardSession(partition: string) {
        guarded.add(partition);
      },
      assertCurrent(value: SiteManualGrant) {
        if (guardOverride) return guardOverride(value);
        if (!allowed || authority.get(key(value)) !== JSON.stringify(value)) throw new Error('private authority failure');
      },
    });
  const manualLogin = (win: FakeWindow, account: string) => {
    assert.equal(win.isDestroyed(), false);
    win.webContents.session.account = account;
    win.webContents.session.cookie = 'SYNTHETIC_COOKIE_DO_NOT_REPORT';
    win.webContents.url = grant().origin + '/manual/complete';
  };
  return {
    grant,
    authorise,
    makeHost,
    windows,
    sessions,
    guarded,
    fromPartition,
    manualLogin,
    setAllowed(value: boolean) {
      allowed = value;
    },
    setLoadGate(value: typeof loadGate) {
      loadGate = value;
    },
    setFetchGate(value: typeof fetchGate) {
      fetchGate = value;
    },
    patchResponse(value: Record<string, unknown>) {
      responsePatch = value;
    },
    setNetworkGuardThrows(value: boolean) {
      networkGuardThrows = value;
    },
  };
}

test('one guarded window uses hardened preferences and admits only the fixed local control requests', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const host = f.makeHost();
  assert.equal((await host.open(grant)).state, 'opened');
  assert.equal((await host.open(grant)).state, 'opened');
  assert.equal(f.windows.length, 1);
  assert.equal(f.windows[0].focuses, 1);
  const win = f.windows[0],
    prefs = win.options.webPreferences,
    ses = win.webContents.session;
  assert.match(win.partition, /^persist:harness-site-[a-f0-9]{64}$/);
  assert.equal(prefs.nodeIntegration, false);
  assert.equal(prefs.contextIsolation, true);
  assert.equal(prefs.sandbox, true);
  assert.equal(prefs.webviewTag, false);
  assert.equal(prefs.preload, undefined);
  assert.equal(win.webContents.popup?.().action, 'deny');
  for (const details of [
    { url: 'https://outside.example/', method: 'GET', resourceType: 'mainFrame', webContentsId: win.webContents.id },
    { url: grant.origin + '/manual/verify', method: 'POST', resourceType: 'xhr', webContentsId: win.webContents.id },
    { url: grant.origin + '/manual/login?token=private', method: 'GET', resourceType: 'mainFrame', webContentsId: win.webContents.id },
    { url: grant.origin + '/other', method: 'GET', resourceType: 'mainFrame', webContentsId: win.webContents.id },
    { url: grant.origin + '/manual/login', method: 'GET', resourceType: 'subFrame', webContentsId: win.webContents.id },
  ])
    assert.equal(ses.permits(details), false);
  let prevented = false;
  win.webContents.emit(
    'will-redirect',
    {
      preventDefault() {
        prevented = true;
      },
    },
    'https://outside.example',
  );
  assert.equal(prevented, true);
  assert.equal(win.isDestroyed(), true);
  assert.equal((await host.finish(grant)).state, 'unavailable');
  host.close();
});
test('page location alone is insufficient; same-session account/challenge verification yields only opaque proof', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const host = f.makeHost();
  await host.open(grant);
  assert.equal((await host.finish(grant)).state, 'waiting');
  const win = f.windows[0],
    ses = win.webContents.session;
  f.manualLogin(win, grant.verifiedAccountRef);
  const result = await host.finish(grant);
  assert.equal(result.state, 'verified');
  assert.equal(win.isDestroyed(), true);
  assert.equal(ses.fetches, 1);
  assert.equal((await host.finish(grant)).state, 'verified');
  assert.equal(ses.fetches, 1);
  for (const marker of [grant.controlChallenge, grant.verifiedAccountRef, ses.cookie])
    assert.equal(JSON.stringify(result).includes(marker), false);
  assert.equal('resume' in host, false);
  assert.equal('execute' in host, false);
  host.close();
});
test('wrong account/challenge, extra body data and absent login never produce verified', async () => {
  for (const mode of ['wrong-account', 'wrong-challenge', 'extra-field', 'no-login']) {
    const f = fixture(),
      grant = f.grant();
    f.authorise(grant);
    const host = f.makeHost();
    await host.open(grant);
    const win = f.windows[0];
    if (mode === 'no-login') win.webContents.url = grant.origin + '/manual/complete';
    else f.manualLogin(win, mode === 'wrong-account' ? 'different-account' : grant.verifiedAccountRef);
    if (mode === 'wrong-challenge') f.patchResponse({ challenge: 'wrong-challenge' });
    if (mode === 'extra-field') f.patchResponse({ cookies: 'must-not-leak' });
    const result = await host.finish(grant);
    assert.notEqual(result.state, 'verified');
    assert.equal(JSON.stringify(result).includes('must-not-leak'), false);
    host.close();
  }
});
test('stable auth partition survives owner reconstruction while other accounts, bindings and origins stay separate', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const first = f.makeHost();
  await first.open(grant);
  const old = f.windows[0];
  f.manualLogin(old, grant.verifiedAccountRef);
  const partition = old.partition;
  first.close();
  const next = { ...grant, generation: 'window-generation-2' };
  f.authorise(next);
  const second = f.makeHost();
  assert.equal((await second.open(next)).state, 'opened');
  assert.equal(f.windows[1].partition, partition);
  assert.equal((await second.finish(next)).state, 'verified');
  second.close();
  for (const patch of [
    { verifiedAccountRef: 'synthetic-account-b' },
    { connectionId: 'connection-b' },
    { authBindingGeneration: 2 },
    { origin: 'http://127.0.0.1:41236' },
  ]) {
    const isolated = { ...next, ...patch, generation: `window-generation-${f.windows.length + 2}` };
    f.authorise(isolated);
    const host = f.makeHost();
    await host.open(isolated);
    const win = f.windows.at(-1)!;
    assert.notEqual(win.partition, partition);
    assert.equal(win.webContents.session.account, null);
    assert.equal((await host.finish(isolated)).state, 'waiting');
    host.close();
  }
});
test('closed window, lost session, stale grant and explicit invalidation cannot return a proof', async () => {
  for (const mode of ['closed', 'session-lost', 'revoked', 'invalidated', 'stale-ref']) {
    const f = fixture(),
      grant = f.grant();
    f.authorise(grant);
    const host = f.makeHost();
    await host.open(grant);
    const win = f.windows[0];
    f.manualLogin(win, grant.verifiedAccountRef);
    if (mode === 'closed') win.destroy();
    if (mode === 'session-lost') f.sessions.delete(win.partition);
    if (mode === 'revoked') f.setAllowed(false);
    if (mode === 'invalidated') host.invalidate(grant.ref, grant.generation);
    const attempted = mode === 'stale-ref' ? { ...grant, ref: { ...grant.ref, expectedRevision: 2 } } : grant;
    assert.notEqual((await host.finish(attempted)).state, 'verified');
    assert.equal(win.webContents.session.fetches, 0);
    host.close();
  }
});
test('late verification after invalidation stays blocked and duplicate finish performs one fixed read', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const host = f.makeHost();
  await host.open(grant);
  f.manualLogin(f.windows[0], grant.verifiedAccountRef);
  let release!: () => void;
  f.setFetchGate(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  const pending = host.finish(grant),
    duplicate = host.finish(grant);
  assert.equal(f.windows[0].webContents.session.fetches, 1);
  host.invalidate(grant.ref, grant.generation);
  release();
  assert.notEqual((await pending).state, 'verified');
  assert.notEqual((await duplicate).state, 'verified');
  host.close();
});
test('unknown providers and invalid asynchronous authority do not open windows or visit a site', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const host = f.makeHost();
  assert.equal((await host.open({ ...grant, providerId: 'unknown-provider' })).state, 'unavailable');
  assert.equal(f.windows.length, 0);
  assert.equal(f.guarded.size, 0);
  for (const invalid of [() => false, () => Promise.reject(new Error('private error'))]) {
    const denied = f.makeHost(invalid);
    assert.equal((await denied.open(grant)).state, 'unavailable');
  }
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(f.windows.length, 0);
  host.close();
});
test('duplicate pending opens own their grant and cannot publish an old window after caller mutation/invalidation', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const host = f.makeHost();
  let release!: () => void;
  f.setLoadGate(
    () =>
      new Promise<void>((done) => {
        release = done;
      }),
  );
  const originalRef = { ...grant.ref },
    generation = grant.generation;
  const first = host.open(grant),
    duplicate = host.open(grant);
  assert.equal(f.windows.length, 1);
  grant.ref = { ...grant.ref, expectedRevision: 2 };
  grant.generation = 'window-generation-2';
  f.authorise(grant);
  host.invalidate(originalRef, generation);
  release();
  assert.notEqual((await first).state, 'opened');
  assert.notEqual((await duplicate).state, 'opened');
  assert.equal(f.windows[0].isDestroyed(), true);
  f.setLoadGate(null);
  assert.equal((await host.open(grant)).state, 'opened');
  assert.equal(f.windows.length, 2);
  host.close();
});
test('a failed network guard cannot be skipped by retrying the same session', async () => {
  const f = fixture(),
    grant = f.grant();
  f.authorise(grant);
  const host = f.makeHost();
  f.setNetworkGuardThrows(true);
  assert.equal((await host.open(grant)).state, 'unavailable');
  f.setNetworkGuardThrows(false);
  assert.equal((await host.open(grant)).state, 'unavailable');
  assert.equal(f.windows.length, 0);
  host.close();
});
