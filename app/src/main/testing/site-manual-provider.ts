import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { parseUniqueJson } from '../../../../core/src/adapters/manifest.js';
import type { SiteCheckpointRef } from '../../../../core/src/sites/automation-handoff.js';

/** Local acceptance fixture only. Importing this module never starts a server or opens a browser. */
export const SITE_MANUAL_ACCOUNTS = ['synthetic-account-a', 'synthetic-account-b'] as const;
type Account = (typeof SITE_MANUAL_ACCOUNTS)[number];
export interface SiteManualProviderBinding {
  ref: SiteCheckpointRef;
  generation: string;
  accountRef: string;
}
export interface SiteManualProvider {
  readonly providerId: 'harness-local-control-v1';
  readonly origin: string;
  issue(input: SiteManualProviderBinding): Readonly<{ challenge: string }>;
  revoke(challenge: string): void;
  close(): Promise<void>;
}
interface BrowserSession {
  csrf: string;
  account: Account | null;
  expiresAt: number | null;
}
interface Grant {
  binding: Readonly<SiteManualProviderBinding>;
  revoked: boolean;
  proofs: Map<string, string>;
}
class HttpFailure extends Error {
  constructor(readonly status: number) {
    super('CONTROL_REQUEST_REJECTED');
  }
}
const token = () => randomBytes(32).toString('base64url');
const AUTH_TTL_SECONDS = 3600;
const isToken = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
function exact(value: unknown, keys: string[]): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('SITE_MANUAL_INVALID_BINDING');
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== keys.length || keys.some((key) => !Object.hasOwn(row, key)))
    throw new Error('SITE_MANUAL_INVALID_BINDING');
  return row;
}
function id(value: unknown): string {
  if (typeof value !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,255}$/.test(value)) throw new Error('SITE_MANUAL_INVALID_BINDING');
  return value;
}
function binding(input: SiteManualProviderBinding): Readonly<SiteManualProviderBinding> {
  const row = exact(input, ['ref', 'generation', 'accountRef']),
    r = exact(row.ref, ['automationId', 'checkpointId', 'expectedRevision']);
  if (
    !Number.isSafeInteger(r.expectedRevision) ||
    (r.expectedRevision as number) < 1 ||
    !SITE_MANUAL_ACCOUNTS.some((account) => account === row.accountRef)
  )
    throw new Error('SITE_MANUAL_INVALID_BINDING');
  return Object.freeze({
    ref: Object.freeze({
      automationId: id(r.automationId),
      checkpointId: id(r.checkpointId),
      expectedRevision: r.expectedRevision as number,
    }),
    generation: id(row.generation),
    accountRef: row.accountRef as Account,
  });
}
async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.byteLength;
    if (size <= 4096) chunks.push(bytes);
  }
  if (size > 4096) throw new HttpFailure(413);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new HttpFailure(400);
  }
}
const headers = {
  'Cache-Control': 'no-store',
  Pragma: 'no-cache',
  'Content-Security-Policy': "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'",
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
};
function json(response: ServerResponse, status: number, body: Record<string, unknown>): void {
  response.writeHead(status, { ...headers, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}
function html(session: BrowserSession, complete: boolean): string {
  // All visible text is fixed or one of the two server-owned synthetic labels.
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><title>Harness QA — ручной вход</title></head><body><h1>Учебный ручной вход</h1>${complete ? `<p>Вход завершён: ${session.account}.</p>` : '<p>Выберите учебный аккаунт и подтвердите вход вручную.</p>'}${session.account && !complete ? '<p>Предыдущий вход сохранён. <a href="/manual/complete">Продолжить сохранённый вход</a></p>' : ''}<form action="/manual/login" method="post"><input type="hidden" name="csrf" value="${session.csrf}"><p><label><input type="radio" name="account" value="synthetic-account-a" required>Учебный аккаунт A</label></p><p><label><input type="radio" name="account" value="synthetic-account-b" required>Учебный аккаунт B</label></p><button type="submit">Подтвердить учебный вход</button></form></body></html>`;
}

export async function startSiteManualProvider(): Promise<SiteManualProvider> {
  const cookieName = `harness_manual_${randomBytes(12).toString('hex')}`;
  const sessions = new Map<string, BrowserSession>(),
    grants = new Map<string, Grant>(),
    fingerprints = new Map<string, string>(),
    active = new Map<string, string>();
  let origin = '',
    closed = false,
    closing: Promise<void> | null = null;
  function browser(request: IncomingMessage): { key: string; session: BrowserSession } | null {
    const matches = (request.headers.cookie ?? '')
      .split(';')
      .map((part) => part.trim())
      .filter((part) => part.startsWith(`${cookieName}=`));
    if (matches.length !== 1) return null;
    const key = matches[0].slice(cookieName.length + 1),
      session = isToken(key) ? sessions.get(key) : undefined;
    if (session?.account && (session.expiresAt === null || !Number.isFinite(session.expiresAt) || Date.now() >= session.expiresAt)) {
      sessions.delete(key);
      return null;
    }
    return session ? { key, session } : null;
  }
  function setCookie(response: ServerResponse, key: string, session: BrowserSession): void {
    const lifetime =
      session.account && session.expiresAt !== null
        ? `; Max-Age=${Math.max(0, Math.min(AUTH_TTL_SECONDS, Math.ceil((session.expiresAt - Date.now()) / 1000)))}; Expires=${new Date(session.expiresAt).toUTCString()}`
        : '';
    response.setHeader('Set-Cookie', `${cookieName}=${key}; Path=/manual; HttpOnly; SameSite=Strict${lifetime}`);
  }
  function sendPage(response: ServerResponse, session: BrowserSession, complete: boolean): void {
    response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
    response.end(html(session, complete));
  }
  async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
    if (closed) {
      json(response, 409, { state: 'unavailable' });
      return;
    }
    if (request.socket.remoteAddress !== '127.0.0.1' || request.headers.host !== new URL(origin).host) {
      json(response, 403, { state: 'unavailable' });
      return;
    }
    const route = request.url;
    if (request.method === 'GET' && route === '/manual/login') {
      let current = browser(request);
      if (!current) {
        const key = token(),
          session: BrowserSession = { csrf: token(), account: null, expiresAt: null };
        sessions.set(key, session);
        current = { key, session };
      }
      setCookie(response, current.key, current.session);
      sendPage(response, current.session, false);
      return;
    }
    if (request.method === 'POST' && route === '/manual/login') {
      if (request.headers.origin !== origin) throw new HttpFailure(403);
      if (request.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') throw new HttpFailure(415);
      const current = browser(request);
      if (!current) throw new HttpFailure(403);
      const form = new URLSearchParams(await readBody(request));
      if (closed) throw new HttpFailure(409);
      if (
        [...form.keys()].length !== 2 ||
        form.getAll('csrf').length !== 1 ||
        form.getAll('account').length !== 1 ||
        form.get('csrf') !== current.session.csrf
      )
        throw new HttpFailure(403);
      const account = SITE_MANUAL_ACCOUNTS.find((value) => value === form.get('account'));
      if (!account) throw new HttpFailure(400);
      current.session.account = account;
      current.session.expiresAt = Date.now() + AUTH_TTL_SECONDS * 1000;
      setCookie(response, current.key, current.session);
      response.writeHead(303, { ...headers, Location: '/manual/complete' });
      response.end();
      return;
    }
    if (request.method === 'GET' && route === '/manual/complete') {
      const current = browser(request);
      if (!current?.session.account) {
        response.writeHead(303, { ...headers, Location: '/manual/login' });
        response.end();
        return;
      }
      sendPage(response, current.session, true);
      return;
    }
    if (request.method === 'POST' && route === '/manual/verify') {
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpFailure(415);
      let body: Record<string, unknown>;
      try {
        body = exact(parseUniqueJson(await readBody(request)), ['challenge']);
      } catch (error) {
        if (error instanceof HttpFailure) throw error;
        throw new HttpFailure(400);
      }
      if (!isToken(body.challenge)) throw new HttpFailure(400);
      const current = browser(request);
      if (!current?.session.account) {
        json(response, 401, { state: 'waiting' });
        return;
      }
      const grant = grants.get(body.challenge);
      if (closed || !grant || grant.revoked || grant.binding.accountRef !== current.session.account) {
        json(response, 409, { state: 'waiting' });
        return;
      }
      let proofId = grant.proofs.get(current.key);
      if (!proofId) {
        proofId = token();
        grant.proofs.set(current.key, proofId);
      }
      json(response, 200, { state: 'verified', challenge: body.challenge, accountRef: current.session.account, proofId });
      return;
    }
    json(response, 404, { state: 'unavailable' });
  }
  const server = createServer({ maxHeaderSize: 8192 }, (request, response) => {
    void handle(request, response).catch((error: unknown) => {
      if (!response.headersSent && !response.writableEnded)
        json(response, error instanceof HttpFailure ? error.status : 500, { state: 'unavailable' });
      else response.destroy();
    });
  });
  server.requestTimeout = 5000;
  server.headersTimeout = 5000;
  server.keepAliveTimeout = 1000;
  server.on('error', () => {
    closed = true;
    for (const grant of grants.values()) grant.revoked = true;
  });
  await new Promise<void>((resolve, reject) => {
    const failed = () => reject(new Error('SITE_MANUAL_PROVIDER_UNAVAILABLE'));
    server.once('error', failed);
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      server.removeListener('error', failed);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string' || address.address !== '127.0.0.1') {
    server.close();
    throw new Error('SITE_MANUAL_PROVIDER_UNAVAILABLE');
  }
  origin = `http://127.0.0.1:${address.port}`;
  return Object.freeze({
    providerId: 'harness-local-control-v1' as const,
    origin,
    issue(input: SiteManualProviderBinding) {
      if (closed) throw new Error('SITE_MANUAL_PROVIDER_CLOSED');
      const owned = binding(input),
        fingerprint = JSON.stringify(owned);
      const previousChallenge = fingerprints.get(fingerprint),
        previous = previousChallenge ? grants.get(previousChallenge) : undefined;
      if (previous?.revoked) throw new Error('SITE_MANUAL_GRANT_REVOKED');
      if (previousChallenge) return Object.freeze({ challenge: previousChallenge });
      const checkpoint = JSON.stringify([owned.ref.automationId, owned.ref.checkpointId]);
      const old = active.get(checkpoint);
      if (old) grants.get(old)!.revoked = true;
      const challenge = token();
      grants.set(challenge, { binding: owned, revoked: false, proofs: new Map() });
      fingerprints.set(fingerprint, challenge);
      active.set(checkpoint, challenge);
      return Object.freeze({ challenge });
    },
    revoke(challenge: string) {
      const grant = grants.get(challenge);
      if (grant) grant.revoked = true;
    },
    close() {
      if (closing) return closing;
      closed = true;
      for (const grant of grants.values()) grant.revoked = true;
      sessions.clear();
      closing = new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
      return closing;
    },
  });
}
