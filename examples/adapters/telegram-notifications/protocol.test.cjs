'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { Readable } = require('node:stream');
const { TEXT, DESTINATIONS, MAX_WIRE_BYTES, canonical, parseRequest, parseWire, isChatId, handle, run } = require('./main.cjs');
const BASE = '45ccc6665e39c9580dc57fd6aedfd2a272782766';
const TRANSPORT_BLOB = '0db2f71d0719263956a6a5cb21f3d23e113d38fb';
const root = path.resolve(__dirname, '../../..');
const source = execFileSync('git', ['show', BASE + ':core/src/adapters/transport.ts'], { cwd: root, encoding: 'utf8' });
assert.equal(
  execFileSync('git', ['rev-parse', BASE + ':core/src/adapters/transport.ts'], { cwd: root, encoding: 'utf8' }).trim(),
  TRANSPORT_BLOB,
);
const start = source.indexOf('  const wire: Record<string, unknown> = {');
const end = source.indexOf('  const input = canonical(wire as Json);', start);
assert.ok(start >= 0 && end > start);
const expression = source.slice(start, end);
const makeWire = new Function('request', expression.replace('const wire: Record<string, unknown>', 'const wire') + '\nreturn wire;');
const TOKEN = 'SYNTHETIC_TOKEN_NO_NETWORK';
const CHAT = '-4503599627370495';
function request(method = 'preflight') {
  return {
    protocol: 1,
    method,
    key: '37c412af-5f75-4d96-bb08-e28dd18c8b27',
    operation: 'notify',
    destination: DESTINATIONS[1],
    config: {},
    input: { requestId: 'participation:fixture-1', requestVersion: 1, text: TEXT },
    secrets: method === 'execute' ? { botToken: TOKEN, chatId: CHAT } : {},
  };
}
async function capture(bytes, ...args) {
  let stdout = '',
    stderr = '';
  const code = await run(
    Readable.from([bytes]),
    {
      write(part) {
        stdout += part;
      },
    },
    {
      write(part) {
        stderr += part;
      },
    },
    ...args,
  );
  return { code, stdout, stderr };
}
test('literal baseline transport produces the accepted protocol wire without connectionId', () => {
  for (const method of ['preflight', 'execute', 'status']) {
    const host = { ...request(method), connectionId: '72426a85-7a94-4895-8eae-9b2151cafb30' };
    if (method === 'execute') host.facts = { destination: host.destination, capability: 'generic.notify' };
    const wire = parseWire(Buffer.from(canonical(makeWire(host))));
    assert.equal(Object.hasOwn(wire, 'connectionId'), false);
    assert.deepEqual(parseRequest(wire), wire);
    assert.throws(() => parseRequest({ ...wire, connectionId: host.connectionId }), /TELEGRAM_BAD_REQUEST/);
  }
  console.log(
    'TRANSPORT_PIN ' +
      JSON.stringify({ revision: BASE, blob: TRANSPORT_BLOB, expressionSha256: createHash('sha256').update(expression).digest('hex') }),
  );
});
test('preflight is local only, secret-free, and echoes either exact allowed root in facts', async () => {
  for (const destination of DESTINATIONS) {
    const result = await handle({ ...request(), destination });
    assert.equal(result.reply.state, 'ready');
    assert.deepEqual(result.reply.facts, { destination, capability: 'generic.notify' });
    assert.deepEqual(result.reply.checked, ['runtime', 'config', 'connection']);
    assert.ok(!JSON.stringify(result).includes('authenticated'));
  }
  const result = await capture(Buffer.from(canonical(request())));
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.equal(JSON.parse(result.stdout).state, 'ready');
});
test('exact destination guard rejects normalization aliases, credentials, ports and empty delimiters', () => {
  for (const destination of [
    'http://api.telegram.org/',
    'https://api.telegram.org/?',
    'https://api.telegram.org/#',
    'https://api.telegram.org:443/',
    'https://user@api.telegram.org/',
    'https://API.TELEGRAM.ORG/',
    'https://other.invalid/',
    'https://api.telegram.org/sendMessage',
  ])
    assert.throws(() => parseRequest({ ...request(), destination }), /TELEGRAM_BAD_REQUEST/);
});
test('input is closed, fixed text only, and request metadata stays opaque and bounded', () => {
  const good = request();
  assert.equal(
    parseRequest({ ...good, input: { ...good.input, requestId: 'a'.repeat(200), requestVersion: Number.MAX_SAFE_INTEGER } }).input.requestId
      .length,
    200,
  );
  for (const input of [
    { ...good.input, requestId: 'a'.repeat(201) },
    { ...good.input, requestId: '' },
    { ...good.input, requestId: 'url/path' },
    { ...good.input, requestId: 'личное' },
    { ...good.input, requestVersion: 0 },
    { ...good.input, requestVersion: 1.5 },
    { ...good.input, requestVersion: Number.MAX_SAFE_INTEGER + 1 },
    { ...good.input, text: 'Owner message' },
    { ...good.input, owner: 'Private' },
  ])
    assert.throws(() => parseRequest({ ...good, input }), /TELEGRAM_BAD_REQUEST/);
  for (const config of [{ token: TOKEN }, { url: 'https://other.invalid/' }])
    assert.throws(() => parseRequest({ ...good, config }), /TELEGRAM_BAD_REQUEST/);
});
test('execute secrets are exact protected names and never needed by preflight or status', async () => {
  const good = request('execute');
  assert.deepEqual(parseRequest(good).secrets, good.secrets);
  for (const secrets of [
    {},
    { botToken: TOKEN },
    { chatId: CHAT },
    { ...good.secrets, arbitrary: 'secret' },
    { botToken: TOKEN + '/getMe', chatId: CHAT },
    { botToken: TOKEN, chatId: '../private' },
  ]) {
    assert.throws(() => parseRequest({ ...good, secrets }), /TELEGRAM_BAD_REQUEST/);
    const result = await handle({ ...good, secrets });
    assert.equal(result.reply.state, 'rejected');
    assert.ok(!JSON.stringify(result).includes(TOKEN));
    assert.ok(!JSON.stringify(result).includes(CHAT));
  }
  for (const method of ['preflight', 'status'])
    assert.throws(() => parseRequest({ ...request(method), secrets: good.secrets }), /TELEGRAM_BAD_REQUEST/);
});
test('chat ID grammar is a bounded numeric ID or basic ASCII username', () => {
  for (const id of ['1', '-1', CHAT, '@Synthetic_Test_Chat']) assert.equal(isChatId(id), true);
  for (const id of ['', '0', '-0', '01', '+1', '4503599627370496', '@abcd', '@' + 'x'.repeat(33), '@юзер', ' https://t.me/owner'])
    assert.equal(isChatId(id), false);
});
test('optional facts and externalId stay closed; unsupported methods and missing wire fields fail', () => {
  const good = request();
  assert.deepEqual(
    parseRequest({ ...good, externalId: '123', facts: { destination: good.destination, capability: 'generic.notify' } }).externalId,
    '123',
  );
  for (const extra of [
    { method: 'cancel' },
    { operation: 'send' },
    { facts: { destination: good.destination, capability: 'generic.read' } },
    { facts: { destination: good.destination, capability: 'generic.notify', account: CHAT } },
    { externalId: {} },
  ])
    assert.throws(() => parseRequest({ ...good, ...extra }), /TELEGRAM_BAD_REQUEST/);
  for (const key of Object.keys(good)) {
    const value = { ...good };
    delete value[key];
    assert.throws(() => parseRequest(value), /TELEGRAM_BAD_REQUEST/);
  }
});
test('canonical wire rejects duplicate keys, invalid UTF8 and overflow with fixed diagnostics', async () => {
  for (const bytes of [
    Buffer.from(canonical(request()).replace('"protocol":1', '"protocol":1,"protocol":1')),
    Buffer.from([255]),
    Buffer.alloc(MAX_WIRE_BYTES + 1, 120),
  ]) {
    assert.throws(() => parseWire(bytes), /TELEGRAM_BAD_REQUEST/);
    const result = await capture(bytes);
    assert.equal(result.code, 2);
    assert.equal(result.stdout, '');
    assert.equal(result.stderr, 'TELEGRAM_BAD_REQUEST\n');
  }
});
test('unsolicited status never claims absence, success or a reconciliation capability', async () => {
  const result = await handle(request('status'));
  assert.equal(result.reply.state, 'unknown');
  assert.equal(result.reply.output, undefined);
  assert.equal(result.reply.externalId, undefined);
});
test('parsed inputs are detached and a malformed envelope never reflects secrets', async () => {
  const supplied = request('execute');
  const parsed = parseRequest(supplied);
  supplied.input.text = 'changed';
  supplied.secrets.chatId = '@changed';
  assert.equal(parsed.input.text, TEXT);
  assert.equal(parsed.secrets.chatId, CHAT);
  const result = await handle({ ...request(), protocol: 2, key: TOKEN, secrets: { botToken: TOKEN, chatId: CHAT } });
  assert.equal(result.reply, null);
  assert.equal(result.diagnostic, 'TELEGRAM_BAD_REQUEST');
});
module.exports = { request, TOKEN, CHAT };
