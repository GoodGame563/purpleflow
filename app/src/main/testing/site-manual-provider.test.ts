import assert from 'node:assert/strict';
import test from 'node:test';
import { startSiteManualProvider, type SiteManualProvider } from './site-manual-provider';

const binding = (accountRef = 'synthetic-account-a') => ({
  ref: { automationId: 'automation-a', checkpointId: 'checkpoint-a', expectedRevision: 1 },
  generation: 'generation-1',
  accountRef,
});
class CookieJar {
  private cookie = '';
  constructor(readonly origin: string) {}
  async request(path: string, init: RequestInit = {}) {
    const headers = new Headers(init.headers);
    if (this.cookie) headers.set('Cookie', this.cookie);
    const response = await fetch(this.origin + path, { ...init, headers, redirect: 'manual' });
    const cookie = response.headers.get('set-cookie');
    if (cookie) this.cookie = cookie.split(';')[0];
    return response;
  }
  async login(account: string) {
    const page = await this.request('/manual/login');
    const html = await page.text();
    const csrf = /name="csrf" value="([A-Za-z0-9_-]+)"/.exec(html)?.[1];
    assert.ok(csrf);
    return this.request('/manual/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: this.origin },
      body: new URLSearchParams({ account, csrf }),
    });
  }
  verify(challenge: string, extra: Record<string, unknown> = {}) {
    return this.request('/manual/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ challenge, ...extra }),
    });
  }
}
async function fixture(t: test.TestContext): Promise<SiteManualProvider> {
  const provider = await startSiteManualProvider();
  t.after(() => provider.close());
  assert.match(provider.origin, /^http:\/\/127\.0\.0\.1:[1-9][0-9]*$/);
  assert.equal(provider.providerId, 'harness-local-control-v1');
  return provider;
}

test('explicit loopback fixture serves a script-free native form and confirms the actual session/account for c312', async (t) => {
  const provider = await fixture(t),
    owner = new CookieJar(provider.origin);
  const { challenge } = provider.issue(binding());
  assert.equal((await owner.verify(challenge)).status, 401);
  const page = await owner.request('/manual/login');
  const cookie = page.headers.get('set-cookie') ?? '';
  assert.equal(/HttpOnly/i.test(cookie), true, 'cookie must be HttpOnly');
  assert.equal(/SameSite=Strict/i.test(cookie), true, 'cookie must be same-site');
  const html = await page.text();
  assert.equal(/<form[^>]+method="post"/.test(html), true, 'native login form is required');
  assert.equal(/<script|<iframe|\bsrc=|https?:\/\//i.test(html), false, 'HTML must have no scripts or outside assets');
  assert.match(page.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  const login = await owner.login('synthetic-account-a');
  assert.equal(login.status, 303);
  assert.equal(login.headers.get('location'), '/manual/complete');
  await login.text();
  const complete = await owner.request('/manual/complete');
  assert.equal(complete.status, 200);
  await complete.text();
  const response = await owner.verify(challenge);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8');
  const text = await response.text();
  assert.ok(Buffer.byteLength(text) <= 4096);
  const result = JSON.parse(text);
  assert.deepEqual(Object.keys(result).sort(), ['accountRef', 'challenge', 'proofId', 'state']);
  assert.equal(result.state, 'verified');
  assert.equal(result.challenge, challenge);
  assert.equal(result.accountRef, 'synthetic-account-a');
  assert.equal(typeof result.proofId === 'string' && /^[A-Za-z0-9_-]{16,128}$/.test(result.proofId), true, 'proof must be opaque');
  assert.equal((await (await owner.verify(challenge)).json()).proofId, result.proofId);
});
test('two isolated cookie jars do not share login, and an expected account cannot replace the actual one', async (t) => {
  const provider = await fixture(t),
    a = new CookieJar(provider.origin),
    b = new CookieJar(provider.origin);
  const first = provider.issue(binding());
  const login = await a.login('synthetic-account-a');
  await login.text();
  assert.equal((await b.verify(first.challenge)).status, 401);
  const secondLogin = await b.login('synthetic-account-b');
  await secondLogin.text();
  assert.equal((await b.verify(first.challenge)).status, 409);
  const second = provider.issue({ ...binding('synthetic-account-b'), ref: { ...binding().ref, checkpointId: 'checkpoint-b' } });
  const mismatch = await a.verify(second.challenge);
  assert.equal(mismatch.status, 409);
  assert.equal((await mismatch.text()).includes('accountRef'), false);
  assert.equal((await b.verify(second.challenge)).status, 200);
  const sameAccountOtherSession = new CookieJar(provider.origin);
  await (await sameAccountOtherSession.login('synthetic-account-a')).text();
  const originalProof = await (await a.verify(first.challenge)).json();
  const otherProof = await (await sameAccountOtherSession.verify(first.challenge)).json();
  assert.notEqual(otherProof.proofId, originalProof.proofId, 'receipts are bound to the session, not only to account/challenge');
});
test('revocation and new checkpoint generation invalidate old challenges and preserve same grant/session idempotence', async (t) => {
  const provider = await fixture(t),
    jar = new CookieJar(provider.origin);
  const input = binding(),
    issued = provider.issue(input);
  input.ref.expectedRevision = 99;
  input.accountRef = 'synthetic-account-b';
  assert.deepEqual(provider.issue(binding()), issued, 'organizer input was copied');
  await (await jar.login('synthetic-account-a')).text();
  const proof = await (await jar.verify(issued.challenge)).json();
  assert.equal(proof.state, 'verified');
  provider.revoke(issued.challenge);
  assert.equal((await jar.verify(issued.challenge)).status, 409);
  assert.throws(() => provider.issue(binding()), /GRANT_REVOKED/);
  const next = provider.issue({ ...binding(), generation: 'generation-2' });
  const nextProof = await (await jar.verify(next.challenge)).json();
  assert.notEqual(nextProof.proofId, proof.proofId);
  const replacement = provider.issue({ ...binding(), generation: 'generation-3' });
  assert.equal((await jar.verify(next.challenge)).status, 409);
  assert.equal((await jar.verify(replacement.challenge)).status, 200);
});
test('application client reconstruction retains the same live organizer origin/session while another fixture is independent', async (t) => {
  const provider = await fixture(t),
    other = await fixture(t),
    browser = new CookieJar(provider.origin);
  const first = provider.issue(binding());
  await (await browser.login('synthetic-account-a')).text();
  const proof = await (await browser.verify(first.challenge)).json();
  // The client is replaced, not the organizer or cookie jar. Actual Electron restart/GUI is separate.
  const recreatedClient = (challenge: string) => browser.verify(challenge);
  assert.equal((await (await recreatedClient(first.challenge)).json()).proofId, proof.proofId);
  const next = provider.issue({ ...binding(), generation: 'generation-2' });
  assert.equal((await recreatedClient(next.challenge)).status, 200);
  const foreign = new CookieJar(other.origin);
  await (await foreign.login('synthetic-account-a')).text();
  assert.equal((await foreign.verify(next.challenge)).status, 409);
});
test('HTTP clients cannot issue, broaden or select a grant and malformed/foreign requests do not authenticate', async (t) => {
  const provider = await fixture(t),
    jar = new CookieJar(provider.origin),
    issued = provider.issue(binding());
  const rejected = await jar.request('/manual/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: provider.origin },
    body: new URLSearchParams({ account: 'synthetic-account-a' }),
  });
  assert.equal(rejected.status, 403);
  await rejected.text();
  await (await jar.login('synthetic-account-a')).text();
  for (const extra of [
    { accountRef: 'synthetic-account-a' },
    { generation: 'invented' },
    { ref: binding().ref },
    { proofId: 'invented' },
  ]) {
    const response = await jar.verify(issued.challenge, extra);
    assert.equal(response.status, 400);
    await response.text();
  }
  for (const body of ['{"challenge":"x","challenge":"y"}', '[]', '{}', '{']) {
    const response = await jar.request('/manual/verify', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    assert.equal(response.status, 400);
    await response.text();
  }
  const issue = await jar.request('/manual/issue', { method: 'POST', body: JSON.stringify(binding()) });
  assert.equal(issue.status, 404);
  await issue.text();
  const query = await jar.request('/manual/verify?accountRef=synthetic-account-a', {
    method: 'POST',
    body: JSON.stringify({ challenge: issued.challenge }),
  });
  assert.equal(query.status, 404);
  await query.text();
  const oversized = await jar.request('/manual/verify', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'x'.repeat(4097),
  });
  assert.equal(oversized.status, 413);
  await oversized.text();
  const foreign = await jar.request('/manual/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded', Origin: 'https://outside.invalid' },
    body: 'account=synthetic-account-a&csrf=not-authorized',
  });
  assert.equal(foreign.status, 403);
  await foreign.text();
  assert.equal((await jar.verify(issued.challenge)).status, 200);
});
test('the organizer closes explicitly and cannot mint or reuse grants afterwards', async (t) => {
  const provider = await fixture(t),
    issued = provider.issue(binding());
  await provider.close();
  await provider.close();
  provider.revoke(issued.challenge);
  assert.throws(() => provider.issue(binding()), /PROVIDER_CLOSED/);
  await assert.rejects(fetch(provider.origin + '/manual/login'));
});
test('only authenticated cookies persist, repeated GET retains the absolute expiry, and server expiry denies a stale jar', async (t) => {
  const provider = await fixture(t),
    jar = new CookieJar(provider.origin),
    { challenge } = provider.issue(binding());
  const base = Date.now();
  t.mock.timers.enable({ apis: ['Date'], now: base });
  t.after(() => t.mock.timers.reset());
  const first = await jar.request('/manual/login');
  assert.equal(/Max-Age=|Expires=/i.test(first.headers.get('set-cookie') ?? ''), false);
  await first.text();
  const login = await jar.login('synthetic-account-a');
  const cookie = login.headers.get('set-cookie') ?? '';
  assert.equal(Number(/Max-Age=(\d+)/i.exec(cookie)?.[1]), 3600);
  assert.equal(/Expires=/i.test(cookie) && /HttpOnly/i.test(cookie), true);
  await login.text();
  const initialProof = await (await jar.verify(challenge)).json();
  assert.equal(initialProof.state, 'verified');
  t.mock.timers.setTime(base + 600_000);
  const reopened = await jar.request('/manual/login');
  assert.equal(
    Number(/Max-Age=(\d+)/i.exec(reopened.headers.get('set-cookie') ?? '')?.[1]),
    3000,
    'GET must not downgrade or extend the authenticated cookie',
  );
  await reopened.text();
  assert.equal((await (await jar.verify(challenge)).json()).proofId, initialProof.proofId);
  t.mock.timers.setTime(base + 3_600_000);
  const expired = await jar.verify(challenge);
  assert.equal(expired.status, 401);
  await expired.text();
  const retry = await jar.request('/manual/login');
  assert.equal(/Max-Age=|Expires=/i.test(retry.headers.get('set-cookie') ?? ''), false);
  await retry.text();
});
