import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const main = fs.existsSync(path.resolve('src/main/settings.ts')) ? path.resolve('src/main') : path.resolve('app/src/main');
const legacy = 'https://app.purpleschool.ru/api-v2/public/ai-proxy/anthropic';
const encode = (key: string) => Buffer.from(key).toString('base64');

function profile(t: { after(fn: () => void): void }, proxy: object, patch?: object) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-profile-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({
      proxy,
      media: { enabled: true },
      diagnostics: true,
      account: { tokenEnc: encode('old-account'), email: 'old@example.com' },
    }),
  );
  // Isolate the real settings module and disk cache. Only Electron storage is mocked; fetch must never be called.
  const script = `
    const Module = require('node:module');
    const original = Module._load;
    Module._load = function(id, ...args) {
      if (id === 'electron') return { app: { getPath: () => ${JSON.stringify(dir)} }, safeStorage: {
        decryptString: (buffer) => buffer.toString(), encryptString: (text) => Buffer.from(text), isEncryptionAvailable: () => true,
      } };
      return original.call(this, id, ...args);
    };
    let requests = 0; global.fetch = () => { requests++; throw new Error('unexpected network'); };
    const settings = require(${JSON.stringify(path.join(main, 'settings.ts'))});
    const before = settings.coreSettings();
    if (${JSON.stringify(patch ?? null)}) settings.updateSettings(${JSON.stringify(patch ?? {})});
    const account = require(${JSON.stringify(path.join(main, 'account.ts'))}).account;
    Promise.all(Object.values(account).map((fn) => fn())).then(() => {
      console.log(JSON.stringify({ before, after: settings.coreSettings(), public: settings.publicSettings(), requests,
        disk: JSON.parse(require('node:fs').readFileSync(${JSON.stringify(path.join(dir, 'settings.json'))}, 'utf8')) }));
    }).catch((error) => { console.error(error); process.exitCode = 1; });
  `;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=commonjs', '-e', script], {
    encoding: 'utf8',
    env: {
      ...process.env,
      PURPLEFLOW_ACCOUNT: 'on',
      PURPLEFLOW_API_URL: legacy,
      PURPLEFLOW_ERROR_REPORTS: 'on',
      PURPLEFLOW_USAGE_EVENTS: 'on',
    },
  });
  assert.equal(child.status, 0, child.stderr);
  return JSON.parse(child.stdout) as {
    before: { proxy: { baseUrl: string; apiKey: string }; media?: unknown };
    after: { proxy: { baseUrl: string; apiKey: string }; media?: unknown };
    public: { accountEnabled: boolean; account: unknown; media: { enabled: boolean }; diagnostics: boolean };
    requests: number;
    disk: { proxy: { apiKeyEnc: string }; account: { tokenEnc: string } };
  };
}

test('actual old profile cannot restore remote functions or redirect its encrypted key after an address edit', (t) => {
  for (const baseUrl of ['', legacy]) {
    const result = profile(
      t,
      { baseUrl, codexBaseUrl: '', apiKeyEnc: encode('old-secret'), enabled: true },
      {
        proxy: { baseUrl: 'https://own.example/api', enabled: true },
        media: { enabled: true },
        diagnostics: true,
      },
    );
    assert.equal(result.before.proxy.apiKey, '');
    assert.equal(result.after.proxy.apiKey, '');
    assert.equal(result.before.media, undefined);
    assert.equal(result.after.media, undefined);
    assert.equal(result.public.accountEnabled, false);
    assert.equal(result.public.account, null);
    assert.equal(result.public.media.enabled, false);
    assert.equal(result.public.diagnostics, false);
    assert.equal(result.requests, 0);
    assert.equal(result.disk.proxy.apiKeyEnc, '');
    assert.equal(result.disk.account.tokenEnc, '');
  }
});

test('actual profile preserves explicit own proxy, requires new key on destination edit, and accepts explicit replacement', (t) => {
  const own = { baseUrl: 'https://own.example/api', codexBaseUrl: '', apiKeyEnc: encode('own-secret'), enabled: true };
  assert.equal(profile(t, own).before.proxy.apiKey, 'own-secret');
  assert.equal(profile(t, { ...own, baseUrl: '', codexBaseUrl: 'https://own.example/v1' }).before.proxy.apiKey, 'own-secret');
  assert.equal(profile(t, own, { proxy: { codexBaseUrl: 'https://different.example/v1' } }).after.proxy.apiKey, '');
  assert.equal(
    profile(t, own, { proxy: { baseUrl: 'https://different.example/api', apiKey: 'new-secret' } }).after.proxy.apiKey,
    'new-secret',
  );
  assert.equal(profile(t, { ...own, apiKeyEnc: encode('ppk_retired') }).before.proxy.apiKey, '');
});
