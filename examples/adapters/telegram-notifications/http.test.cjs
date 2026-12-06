'use strict';
const { test, after } = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { Readable } = require('node:stream');
const https = require('node:https');
const { TEXT, MAX_RESPONSE_BYTES, HTTP_TIMEOUT_MS, canonical, acknowledgement, postTelegram, handle, run } = require('./main.cjs');
const TOKEN = 'SYNTHETIC_TOKEN_NO_NETWORK';
const CHAT = '-4503599627370495';
let forbiddenNetworkCalls = 0;
const originalRequest = https.request;
https.request = () => {
  forbiddenNetworkCalls++;
  throw new Error('REAL_NETWORK_FORBIDDEN_TEST');
};
after(() => {
  https.request = originalRequest;
  assert.equal(forbiddenNetworkCalls, 0);
});
const request = () => ({
  protocol: 1,
  method: 'execute',
  key: '37c412af-5f75-4d96-bb08-e28dd18c8b27',
  operation: 'notify',
  destination: 'https://api.telegram.org/',
  config: {},
  input: { requestId: 'participation:fixture-1', requestVersion: 1, text: TEXT },
  secrets: { botToken: TOKEN, chatId: CHAT },
  facts: { destination: 'https://api.telegram.org/', capability: 'generic.notify' },
});
const ack = (id = 521) => ({
  statusCode: 200,
  complete: true,
  body: JSON.stringify({
    ok: true,
    result: { message_id: id, chat: { id: CHAT, username: 'SyntheticOnly' }, text: TEXT, arbitrary: TOKEN },
  }),
});
async function capture(value, post) {
  let stdout = '',
    stderr = '';
  const code = await run(
    Readable.from([Buffer.from(canonical(value))]),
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
    post,
  );
  return { code, stdout, stderr };
}
function fakeHttp(behavior) {
  const outgoing = new EventEmitter();
  const incoming = new EventEmitter();
  incoming.statusCode = 200;
  incoming.complete = true;
  let callback, timeout;
  const state = { calls: 0, destroyedRequest: 0, destroyedResponse: 0, cleared: 0, options: null, body: null, timerMs: null };
  outgoing.destroy = () => {
    state.destroyedRequest++;
  };
  incoming.destroy = () => {
    state.destroyedResponse++;
  };
  outgoing.end = (body) => {
    state.body = body;
    behavior?.({ outgoing, incoming, respond: () => callback(incoming), fireTimer: () => timeout() });
  };
  return {
    state,
    outgoing,
    incoming,
    respond: () => callback(incoming),
    fireTimer: () => timeout(),
    ports: {
      requestFactory(options, onResponse) {
        state.calls++;
        state.options = options;
        callback = onResponse;
        return outgoing;
      },
      setTimer(fn, ms) {
        timeout = fn;
        state.timerMs = ms;
        return 17;
      },
      clearTimer(id) {
        assert.equal(id, 17);
        state.cleared++;
      },
    },
  };
}
function fakeAck(body = ack().body) {
  return fakeHttp(({ incoming, respond }) => {
    respond();
    incoming.emit('data', Buffer.from(body));
    incoming.emit('end');
    incoming.emit('close');
  });
}
test('one API acknowledgement yields accepted only, no request metadata, chat or raw response leakage', async () => {
  let calls = 0;
  const result = await capture(request(), async (input) => {
    calls++;
    assert.deepEqual(input, { botToken: TOKEN, chatId: CHAT, text: TEXT });
    assert.ok(Object.isFrozen(input));
    return ack();
  });
  assert.equal(calls, 1);
  assert.equal(result.code, 0);
  assert.equal(result.stderr, '');
  assert.deepEqual(JSON.parse(result.stdout), {
    protocol: 1,
    method: 'execute',
    key: request().key,
    operation: 'notify',
    state: 'succeeded',
    output: { accepted: true },
    artifacts: {},
    externalId: '521',
  });
  for (const secret of [TOKEN, CHAT, 'SyntheticOnly', request().input.requestId]) assert.ok(!result.stdout.includes(secret));
});
test('known API rejections are bounded and never repeat or expose description, retry or migration data', async () => {
  for (const statusCode of [400, 401, 403, 404, 429]) {
    let calls = 0;
    const result = await capture(request(), async () => {
      calls++;
      return {
        statusCode,
        complete: true,
        body: JSON.stringify({
          ok: false,
          error_code: statusCode,
          description: 'https://api.telegram.org/bot' + TOKEN + '/' + CHAT,
          parameters: { retry_after: 1, migrate_to_chat_id: CHAT },
        }),
      };
    });
    assert.equal(calls, 1);
    assert.equal(JSON.parse(result.stdout).state, 'rejected');
    assert.equal(JSON.parse(result.stdout).output, undefined);
    assert.equal(result.stderr, 'TELEGRAM_REJECTED\n');
    assert.ok(!JSON.stringify(result).includes(TOKEN));
    assert.ok(!JSON.stringify(result).includes(CHAT));
  }
});
test('message ID and error code integrality is proven from exact response lexemes before JSON rounding', async () => {
  const ids = [
    ['1', '1'],
    ['1.0', '1'],
    ['1e0', '1'],
    ['10e-1', '1'],
    ['1.10e1', '11'],
    ['9007199254740991', '9007199254740991'],
    ['9.007199254740991e15', '9007199254740991'],
    ['1.0000000000000001', null],
    ['9007199254740991.1', null],
    ['9007199254740993', null],
    ['1e309', null],
    ['1e-309', null],
    ['0e99999999999999999999999', null],
  ];
  for (const [lexeme, id] of ids) {
    let calls = 0;
    const result = await capture(request(), async () => {
      calls++;
      return { statusCode: 200, complete: true, body: Buffer.from('{"ok":true,"result":{"message_id":' + lexeme + '}}') };
    });
    const reply = JSON.parse(result.stdout);
    assert.equal(calls, 1);
    assert.equal(reply.state, id === null ? 'unknown' : 'succeeded', lexeme);
    assert.equal(reply.externalId, id === null ? undefined : id);
  }
  for (const [lexeme, state] of [
    ['400', 'rejected'],
    ['400.0', 'rejected'],
    ['4e2', 'rejected'],
    ['400.00000000000001', 'unknown'],
    ['4.0000000000000001e2', 'unknown'],
    ['399.99999999999999', 'unknown'],
  ]) {
    let calls = 0;
    const result = await capture(request(), async () => {
      calls++;
      return { statusCode: 400, complete: true, body: Buffer.from('{"ok":false,"error_code":' + lexeme + '}') };
    });
    assert.equal(calls, 1);
    assert.equal(JSON.parse(result.stdout).state, state, lexeme);
  }
});
test('ambiguous status, malformed success, unsafe identifiers, duplicate keys and partial bodies stay unknown', async () => {
  const variants = [
    ...[301, 302, 307, 408, 500, 503].map((statusCode) => ({ ...ack(), statusCode })),
    ...[0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, '521', null].map((id) => ack(id)),
    { ...ack(), complete: false },
    { ...ack(), body: '{"ok":true}' },
    { ...ack(), body: '{"ok":true,"result":[]}' },
    { ...ack(), body: '{"ok":true,"result":{"message_id":521},"error_code":400}' },
    { statusCode: 200, complete: true, body: '{"ok":false,"error_code":400}' },
    { statusCode: 400, complete: true, body: '{"ok":false,"error_code":403}' },
    { statusCode: 400, complete: true, body: '{"ok":false,"error_code":"400"}' },
    { statusCode: 400, complete: true, body: '{"ok":false,"error_code":400,"result":{"message_id":521}}' },
    { ...ack(), body: '{"ok":false,"ok":true,"result":{"message_id":521}}' },
    { ...ack(), body: '{"ok":true,"result":{"message_id":521,"message_\\u0069d":522}}' },
    { ...ack(), body: '{"ok":true,"result":' },
    { ...ack(), body: TOKEN },
    { ...ack(), body: Buffer.from([255]) },
    { ...ack(), body: ' '.repeat(MAX_RESPONSE_BYTES + 1) },
    { ...ack(), body: '{"ok":true,"result":{"message_id":521},"__proto__":{}}' },
  ];
  for (const outcome of variants) {
    let calls = 0;
    const result = await handle(request(), async () => {
      calls++;
      return outcome;
    });
    assert.equal(calls, 1);
    assert.equal(result.reply.state, 'unknown');
    assert.equal(result.reply.output, undefined);
    assert.equal(result.diagnostic, 'TELEGRAM_UNKNOWN');
    assert.ok(!JSON.stringify(result).includes(TOKEN));
  }
  assert.equal(
    acknowledgement({ ...ack(), body: ' { "ok" : true, "result" : { "message_id" : 521 }, "extra" : [true,null,"ignored"] } ' }).state,
    'succeeded',
  );
});
test('possible acceptance followed by a transport exception remains unknown with one send', async () => {
  let calls = 0;
  const result = await capture(request(), async () => {
    calls++;
    throw new Error('accepted then dropped https://api.telegram.org/bot' + TOKEN + '/sendMessage chat=' + CHAT);
  });
  assert.equal(calls, 1);
  assert.equal(JSON.parse(result.stdout).state, 'unknown');
  assert.equal(result.stderr, 'TELEGRAM_UNKNOWN\n');
  assert.ok(!JSON.stringify(result).includes(TOKEN));
  assert.ok(!JSON.stringify(result).includes(CHAT));
});
test('preflight, unsolicited status and invalid requests never invoke HTTP', async () => {
  let calls = 0;
  const post = async () => {
    calls++;
    return ack();
  };
  const execute = request();
  for (const value of [
    { ...execute, method: 'preflight', secrets: {} },
    { ...execute, method: 'status', secrets: {} },
    { ...execute, input: { ...execute.input, text: 'Private message' } },
    { ...execute, config: { endpoint: 'https://other.invalid/' } },
    { ...execute, secrets: {} },
  ])
    await handle(value, post);
  assert.equal(calls, 0);
});
test('no hidden deduplication: separate calls are separate sends, while each call never retries', async () => {
  let calls = 0;
  const post = async () => {
    calls++;
    throw new Error('uncertain');
  };
  assert.equal((await handle(request(), post)).reply.state, 'unknown');
  assert.equal(calls, 1);
  assert.equal((await handle(request(), post)).reply.state, 'unknown');
  assert.equal(calls, 2);
});
test('async caller mutation cannot change the captured protected recipient or fixed text', async () => {
  const supplied = request();
  let release;
  const waiting = new Promise((resolve) => {
    release = resolve;
  });
  let seen;
  const pending = handle(supplied, async (input) => {
    await waiting;
    seen = input;
    return ack();
  });
  supplied.secrets.chatId = '@different';
  supplied.secrets.botToken = 'different';
  supplied.input.text = 'Private';
  release();
  assert.equal((await pending).reply.state, 'succeeded');
  assert.deepEqual(seen, { botToken: TOKEN, chatId: CHAT, text: TEXT });
});
test('optional externalId is omitted if it coincides with a protected secret', async () => {
  const supplied = request();
  supplied.secrets.chatId = '521';
  const result = await handle(supplied, async () => ack());
  assert.equal(result.reply.state, 'succeeded');
  assert.equal(result.reply.externalId, undefined);
});
test('real HTTPS construction uses one fixed origin/path, TLS, no agent/proxy inheritance and only fixed body', async () => {
  const fake = fakeAck();
  const outcome = await postTelegram(
    { botToken: TOKEN, chatId: CHAT, text: 'must not forward arbitrary text', requestId: 'must not forward identity' },
    fake.ports,
  );
  assert.equal(acknowledgement(outcome).state, 'succeeded');
  assert.equal(fake.state.calls, 1);
  assert.deepEqual(fake.state.options, {
    protocol: 'https:',
    hostname: 'api.telegram.org',
    port: 443,
    method: 'POST',
    path: '/bot' + TOKEN + '/sendMessage',
    rejectUnauthorized: true,
    agent: false,
    headers: { 'content-type': 'application/json', 'content-length': fake.state.body.length },
  });
  assert.deepEqual(JSON.parse(fake.state.body.toString('utf8')), { chat_id: CHAT, text: TEXT });
  assert.equal(fake.state.timerMs, HTTP_TIMEOUT_MS);
  assert.equal(fake.state.cleared, 1);
});
test('HTTP redirects are not followed and partial responses are not acknowledgements', async () => {
  for (const mode of ['redirect', 'partial']) {
    const fake = fakeHttp(({ incoming, respond }) => {
      incoming.statusCode = mode === 'redirect' ? 302 : 200;
      incoming.complete = mode !== 'partial';
      respond();
      incoming.emit('data', Buffer.from(ack().body));
      incoming.emit('end');
    });
    const result = await handle(request(), (input) => postTelegram(input, fake.ports));
    assert.equal(result.reply.state, 'unknown');
    assert.equal(fake.state.calls, 1);
  }
});
test('absolute timeout destroys one request and ignores a late accepted reply without retry', async () => {
  const fake = fakeHttp();
  const pending = handle(request(), (input) => postTelegram(input, fake.ports));
  assert.equal(fake.state.calls, 1);
  fake.fireTimer();
  const result = await pending;
  assert.equal(result.reply.state, 'unknown');
  assert.equal(fake.state.destroyedRequest, 1);
  fake.respond();
  fake.incoming.emit('data', Buffer.from(ack().body));
  fake.incoming.emit('end');
  assert.equal(result.reply.state, 'unknown');
  fake.outgoing.emit('error', new Error(TOKEN));
  assert.equal(fake.state.calls, 1);
  assert.equal(fake.state.cleared, 1);
});
test('HTTP response overflow, abort, request errors and factory throws produce only safe unknown diagnostics', async () => {
  for (const mode of ['overflow', 'aborted', 'response-error', 'request-error', 'close']) {
    const fake = fakeHttp(({ outgoing, incoming, respond }) => {
      respond();
      if (mode === 'overflow') incoming.emit('data', Buffer.alloc(MAX_RESPONSE_BYTES + 1, 120));
      else if (mode === 'request-error') outgoing.emit('error', new Error(TOKEN + CHAT));
      else if (mode === 'response-error') incoming.emit('error', new Error(TOKEN + CHAT));
      else incoming.emit(mode);
    });
    const result = await capture(request(), (input) => postTelegram(input, fake.ports));
    assert.equal(JSON.parse(result.stdout).state, 'unknown');
    assert.equal(result.stderr, 'TELEGRAM_UNKNOWN\n');
    assert.equal(fake.state.calls, 1);
    assert.ok(!JSON.stringify(result).includes(TOKEN));
    assert.ok(!JSON.stringify(result).includes(CHAT));
  }
  await assert.rejects(
    postTelegram(
      { botToken: TOKEN, chatId: CHAT },
      {
        requestFactory() {
          throw new Error('https://api.telegram.org/bot' + TOKEN);
        },
      },
    ),
    (error) => error.message === 'TELEGRAM_UNKNOWN',
  );
});
