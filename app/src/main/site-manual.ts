import { createHash } from 'node:crypto';
import { BrowserWindow, session, type Session, type OnBeforeRequestListenerDetails } from 'electron';
import type { SiteCheckpointRef } from '../../../core/src/sites/automation-handoff.js';

/** Private Core→main grant. The renderer is allowed to send only the checkpoint ref. */
export interface SiteManualGrant {
  ref: SiteCheckpointRef;
  generation: string;
  profileId: string;
  projectId: string;
  connectionId: string;
  verifiedAccountRef: string;
  authBindingGeneration: number;
  packageDigest: string;
  scriptDigest: string;
  providerId: string;
  origin: string;
  controlChallenge: string;
  initialRoute: string;
}
type Failure = { state: 'unavailable' | 'unknown'; code: string };
export type SiteManualOpenResult = { state: 'opened' } | Failure;
export type SiteManualFinishResult =
  { state: 'waiting'; code: string } | Failure | { state: 'verified'; ref: SiteCheckpointRef; generation: string; proofId: string };
interface Entry {
  grant: Readonly<SiteManualGrant>;
  fingerprint: string;
  key: string;
  partition: string;
  window: BrowserWindow;
  session: Session;
  phase: 'loading' | 'manual' | 'verifying' | 'verified' | 'invalid';
  abort: AbortController;
  opening?: Promise<SiteManualOpenResult>;
  finishing?: Promise<SiteManualFinishResult>;
  proof?: Extract<SiteManualFinishResult, { state: 'verified' }>;
}
const PROVIDER = 'harness-local-control-v1';
const LOGIN = '/manual/login';
const COMPLETE = '/manual/complete';
const VERIFY = '/manual/verify';
const unavailable = (code: string): Failure => ({ state: 'unavailable', code });
const unknown = (code: string): Failure => ({ state: 'unknown', code });
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
function record(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key))) throw new Error('INVALID');
  return row;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(value)) throw new Error('INVALID');
  return value;
}
function ref(value: unknown): SiteCheckpointRef {
  const row = record(value, ['automationId', 'checkpointId', 'expectedRevision']);
  if (!Number.isSafeInteger(row.expectedRevision) || (row.expectedRevision as number) < 1) throw new Error('INVALID');
  return Object.freeze({
    automationId: id(row.automationId),
    checkpointId: id(row.checkpointId),
    expectedRevision: row.expectedRevision as number,
  });
}
function grant(value: unknown): Readonly<SiteManualGrant> {
  const row = record(value, [
    'ref',
    'generation',
    'profileId',
    'projectId',
    'connectionId',
    'verifiedAccountRef',
    'authBindingGeneration',
    'packageDigest',
    'scriptDigest',
    'providerId',
    'origin',
    'controlChallenge',
    'initialRoute',
  ]);
  for (const key of ['packageDigest', 'scriptDigest'])
    if (typeof row[key] !== 'string' || !/^[a-f0-9]{64}$/.test(row[key] as string)) throw new Error('INVALID');
  if (
    !Number.isSafeInteger(row.authBindingGeneration) ||
    (row.authBindingGeneration as number) < 1 ||
    typeof row.origin !== 'string' ||
    typeof row.controlChallenge !== 'string' ||
    !/^[a-zA-Z0-9_-]{16,128}$/.test(row.controlChallenge) ||
    typeof row.initialRoute !== 'string'
  )
    throw new Error('INVALID');
  return Object.freeze({
    ref: ref(row.ref),
    generation: id(row.generation),
    profileId: id(row.profileId),
    projectId: id(row.projectId),
    connectionId: id(row.connectionId),
    verifiedAccountRef: id(row.verifiedAccountRef),
    authBindingGeneration: row.authBindingGeneration as number,
    packageDigest: row.packageDigest as string,
    scriptDigest: row.scriptDigest as string,
    providerId: id(row.providerId),
    origin: row.origin,
    controlChallenge: row.controlChallenge,
    initialRoute: row.initialRoute,
  });
}
function isControl(grant: SiteManualGrant): boolean {
  try {
    const url = new URL(grant.origin);
    return (
      grant.providerId === PROVIDER &&
      grant.initialRoute === LOGIN &&
      url.origin === grant.origin &&
      url.protocol === 'http:' &&
      url.hostname === '127.0.0.1' &&
      Number(url.port) > 0 &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}
const sameRef = (a: SiteCheckpointRef, b: SiteCheckpointRef) =>
  a.automationId === b.automationId && a.checkpointId === b.checkpointId && a.expectedRevision === b.expectedRevision;
const opaqueKey = (grant: Pick<SiteManualGrant, 'ref' | 'generation'>) =>
  JSON.stringify([grant.ref.automationId, grant.ref.checkpointId, grant.ref.expectedRevision, grant.generation]);
function fixedUrl(entry: Entry, value: string): URL | null {
  try {
    const url = new URL(value);
    return url.origin === entry.grant.origin && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

/** Main-owned windows only. No chat/CDP registration, cookies API, model, supervisor or resume callback. */
export class SiteManualSessions {
  private readonly entries = new Map<string, Entry>();
  private readonly partitions = new Map<string, Entry>();
  private readonly guarded = new WeakSet<Session>();
  private readonly failedPartitions = new Set<string>();
  private readonly revoked = new Set<string>();
  constructor(
    private readonly ports: {
      profileId: string;
      /** Inject index.ts guardPreviewSession, never import its startup side effects here. */
      guardSession(partition: string): void;
      /** Private current Core/main grant lease, checked again after every await and at requests. */
      assertCurrent(grant: Readonly<SiteManualGrant>): void;
    },
  ) {}
  private requireVoid(work: () => unknown): boolean {
    try {
      const value = work();
      if (value !== undefined) {
        void Promise.resolve(value).catch(() => undefined);
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }
  private admitted(grant: Readonly<SiteManualGrant>): boolean {
    return (
      grant.profileId === this.ports.profileId &&
      !this.revoked.has(opaqueKey(grant)) &&
      this.requireVoid(() => this.ports.assertCurrent(grant))
    );
  }
  private current(entry: Entry): boolean {
    try {
      return (
        entry.phase !== 'invalid' &&
        this.entries.get(entry.key) === entry &&
        this.partitions.get(entry.partition) === entry &&
        session.fromPartition(entry.partition) === entry.session &&
        this.admitted(entry.grant)
      );
    } catch {
      return false;
    }
  }
  private retire(entry: Entry): void {
    this.revoked.add(opaqueKey(entry.grant));
    entry.phase = 'invalid';
    entry.abort.abort();
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    if (this.partitions.get(entry.partition) === entry) this.partitions.delete(entry.partition);
    if (!entry.window.isDestroyed()) entry.window.destroy();
  }
  private network(entry: Entry, details: OnBeforeRequestListenerDetails): boolean {
    if (!this.current(entry)) return false;
    const url = fixedUrl(entry, details.url);
    if (!url) return false;
    if (url.pathname === VERIFY)
      return (
        entry.phase === 'verifying' &&
        details.method === 'POST' &&
        !details.initiatorOrigin &&
        (details.webContentsId === undefined || details.webContentsId <= 0)
      );
    return (
      (entry.phase === 'manual' || entry.phase === 'loading') &&
      details.resourceType === 'mainFrame' &&
      details.webContentsId === entry.window.webContents.id &&
      ((url.pathname === LOGIN && ['GET', 'POST'].includes(details.method)) || (url.pathname === COMPLETE && details.method === 'GET'))
    );
  }
  private guardNetwork(partition: string, value: Session): void {
    if (this.guarded.has(value)) return;
    value.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      const current = this.partitions.get(partition);
      callback({ cancel: !current || !this.network(current, details) });
    });
    this.guarded.add(value);
  }
  async open(input: SiteManualGrant): Promise<SiteManualOpenResult> {
    let owned: Readonly<SiteManualGrant>;
    try {
      owned = grant(input);
    } catch {
      return unavailable('INVALID_GRANT');
    }
    if (!isControl(owned)) return unavailable('PROVIDER_UNSUPPORTED');
    if (!this.admitted(owned)) {
      if (owned.profileId === this.ports.profileId) this.invalidate(owned.ref, owned.generation);
      return unavailable('GRANT_UNAVAILABLE');
    }
    const key = JSON.stringify([owned.projectId, owned.ref.automationId, owned.ref.checkpointId]);
    const fingerprint = hash(JSON.stringify(owned));
    const existing = this.entries.get(key);
    if (existing && existing.fingerprint === fingerprint) {
      if (!this.current(existing)) {
        this.retire(existing);
        return unavailable('SESSION_LOST');
      }
      if (existing.phase === 'loading' && existing.opening) return existing.opening;
      if (
        existing.phase === 'manual' &&
        !existing.window.isDestroyed() &&
        !existing.window.webContents.isDestroyed() &&
        existing.window.webContents.session === existing.session
      ) {
        existing.window.focus();
        return { state: 'opened' };
      }
      return unavailable('SESSION_BUSY');
    }
    if (existing) this.retire(existing);
    const partition = `persist:harness-site-${hash(JSON.stringify([owned.profileId, owned.projectId, owned.connectionId, owned.verifiedAccountRef, owned.authBindingGeneration, owned.providerId, owned.origin]))}`;
    if (this.partitions.has(partition)) return unavailable('SESSION_BUSY');
    if (this.failedPartitions.has(partition)) return unavailable('SESSION_GUARD_UNAVAILABLE');
    if (!this.requireVoid(() => this.ports.guardSession(partition))) {
      this.failedPartitions.add(partition);
      return unavailable('SESSION_GUARD_UNAVAILABLE');
    }
    let ses: Session;
    try {
      ses = session.fromPartition(partition);
      this.guardNetwork(partition, ses);
    } catch {
      this.failedPartitions.add(partition);
      return unavailable('SESSION_UNAVAILABLE');
    }
    let win: BrowserWindow;
    try {
      win = new BrowserWindow({
        width: 900,
        height: 720,
        show: true,
        title: 'Harness — ручной шаг',
        webPreferences: {
          partition,
          nodeIntegration: false,
          nodeIntegrationInSubFrames: false,
          nodeIntegrationInWorker: false,
          contextIsolation: true,
          sandbox: true,
          webSecurity: true,
          webviewTag: false,
          devTools: false,
          spellcheck: false,
        },
      });
    } catch {
      return unavailable('WINDOW_UNAVAILABLE');
    }
    const entry: Entry = {
      grant: owned,
      fingerprint,
      key,
      partition,
      window: win,
      session: ses,
      phase: 'loading',
      abort: new AbortController(),
    };
    this.entries.set(key, entry);
    this.partitions.set(partition, entry);
    const allowedNavigation = (url: string) => {
      const target = fixedUrl(entry, url);
      return Boolean(target && [LOGIN, COMPLETE].includes(target.pathname));
    };
    const keep = (event: { preventDefault(): void }, url: string) => {
      if (!allowedNavigation(url)) {
        event.preventDefault();
        this.retire(entry);
      }
    };
    try {
      win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
      win.webContents.on('will-navigate', keep);
      win.webContents.on('will-redirect', keep);
      win.webContents.on('did-start-navigation', (details) => {
        if (details.isMainFrame && !allowedNavigation(details.url)) {
          win.webContents.stop();
          this.retire(entry);
        }
      });
      win.webContents.on('render-process-gone', () => this.retire(entry));
      win.once('closed', () => {
        if (entry.phase === 'manual' || entry.phase === 'loading') this.retire(entry);
      });
    } catch {
      this.retire(entry);
      return unavailable('WINDOW_GUARD_UNAVAILABLE');
    }
    entry.opening = (async () => {
      try {
        if (!this.current(entry) || win.webContents.session !== ses) {
          this.retire(entry);
          return unavailable('SESSION_LOST');
        }
        await win.loadURL(owned.origin + LOGIN);
        if (
          !this.current(entry) ||
          win.isDestroyed() ||
          win.webContents.isDestroyed() ||
          win.webContents.session !== ses ||
          !allowedNavigation(win.webContents.getURL())
        ) {
          this.retire(entry);
          return unavailable('SESSION_LOST');
        }
        entry.phase = 'manual';
        return { state: 'opened' } as const;
      } catch {
        this.retire(entry);
        return unknown('OPEN_UNKNOWN');
      }
    })();
    return entry.opening;
  }
  async finish(input: SiteManualGrant): Promise<SiteManualFinishResult> {
    let owned: Readonly<SiteManualGrant>;
    try {
      owned = grant(input);
    } catch {
      return unavailable('INVALID_GRANT');
    }
    if (!isControl(owned)) return unavailable('PROVIDER_UNSUPPORTED');
    if (!this.admitted(owned)) {
      if (owned.profileId === this.ports.profileId) this.invalidate(owned.ref, owned.generation);
      return unavailable('GRANT_UNAVAILABLE');
    }
    const key = JSON.stringify([owned.projectId, owned.ref.automationId, owned.ref.checkpointId]);
    const entry = this.entries.get(key);
    if (!entry || entry.fingerprint !== hash(JSON.stringify(owned))) return unavailable('SESSION_LOST');
    if (!this.current(entry)) {
      this.retire(entry);
      return unavailable('SESSION_LOST');
    }
    if (entry.proof) return entry.proof;
    if (entry.finishing) return entry.finishing;
    if (entry.phase !== 'manual') return { state: 'waiting', code: 'MANUAL_STEP_PENDING' };
    const wc = entry.window.webContents;
    if (entry.window.isDestroyed() || wc.isDestroyed() || wc.session !== entry.session) {
      this.retire(entry);
      return unavailable('SESSION_LOST');
    }
    const page = fixedUrl(entry, wc.getURL());
    if (!page || ![LOGIN, COMPLETE].includes(page.pathname)) {
      this.retire(entry);
      return unavailable('PAGE_MISMATCH');
    }
    if (page.pathname !== COMPLETE || wc.isLoadingMainFrame()) return { state: 'waiting', code: 'MANUAL_STEP_PENDING' };
    entry.phase = 'verifying';
    entry.window.destroy();
    if (!entry.window.isDestroyed() || !wc.isDestroyed()) {
      this.retire(entry);
      return unknown('QUIESCENCE_UNKNOWN');
    }
    entry.finishing = this.verify(entry);
    return entry.finishing;
  }
  private async verify(entry: Entry): Promise<SiteManualFinishResult> {
    try {
      if (!this.current(entry)) {
        this.retire(entry);
        return unavailable('GRANT_UNAVAILABLE');
      }
      const verifierUrl = entry.grant.origin + VERIFY;
      const response = await entry.session.fetch(verifierUrl, {
        method: 'POST',
        redirect: 'error',
        credentials: 'include',
        cache: 'no-store',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ challenge: entry.grant.controlChallenge }),
        signal: AbortSignal.any([entry.abort.signal, AbortSignal.timeout(10000)]),
      });
      if (!this.current(entry)) {
        this.retire(entry);
        return unavailable('GRANT_UNAVAILABLE');
      }
      if (response.status === 401 || response.status === 409) {
        this.retire(entry);
        return { state: 'waiting', code: 'MANUAL_STEP_UNVERIFIED' };
      }
      if (
        response.status !== 200 ||
        response.redirected ||
        response.headers.get('content-type')?.split(';')[0] !== 'application/json' ||
        !response.body
      ) {
        this.retire(entry);
        return unknown('VERIFIER_UNAVAILABLE');
      }
      // Electron Session.fetch does not populate Response.url. The fixed request,
      // redirect:error and Session request guard bind transport; account/challenge bind its reply.
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const next = await reader.read();
        if (!this.current(entry)) {
          await reader.cancel();
          this.retire(entry);
          return unavailable('GRANT_UNAVAILABLE');
        }
        if (next.done) break;
        size += next.value.byteLength;
        if (size > 4096) {
          await reader.cancel();
          this.retire(entry);
          return unknown('VERIFIER_UNAVAILABLE');
        }
        chunks.push(next.value);
      }
      const body = record(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))), [
        'state',
        'challenge',
        'accountRef',
        'proofId',
      ]);
      if (
        body.state !== 'verified' ||
        body.challenge !== entry.grant.controlChallenge ||
        body.accountRef !== entry.grant.verifiedAccountRef ||
        typeof body.proofId !== 'string' ||
        !/^[a-zA-Z0-9_-]{16,128}$/.test(body.proofId)
      ) {
        this.retire(entry);
        return { state: 'waiting', code: 'MANUAL_STEP_UNVERIFIED' };
      }
      if (!this.current(entry)) {
        this.retire(entry);
        return unavailable('GRANT_UNAVAILABLE');
      }
      entry.phase = 'verified';
      entry.proof = Object.freeze({ state: 'verified', ref: entry.grant.ref, generation: entry.grant.generation, proofId: body.proofId });
      return entry.proof;
    } catch {
      this.retire(entry);
      return unknown('VERIFICATION_UNKNOWN');
    }
  }
  invalidate(value: SiteCheckpointRef, generation: string): void {
    let owned: SiteCheckpointRef;
    try {
      owned = ref(value);
      id(generation);
    } catch {
      return;
    }
    this.revoked.add(opaqueKey({ ref: owned, generation }));
    for (const entry of this.entries.values())
      if (sameRef(entry.grant.ref, owned) && entry.grant.generation === generation) this.retire(entry);
  }
  close(): void {
    for (const entry of this.entries.values()) this.retire(entry);
  }
}
