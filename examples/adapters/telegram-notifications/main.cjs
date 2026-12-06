'use strict';
const https = require('node:https');
const DESTINATIONS = ['https://api.telegram.org', 'https://api.telegram.org/'];
const TEXT = 'Harness: требуется ваше участие. Откройте центр запросов.';
const MAX_WIRE_BYTES = 1024 * 1024;
const MAX_RESPONSE_BYTES = 64 * 1024;
const HTTP_TIMEOUT_MS = 10000;
const FORBIDDEN = ['__proto__', 'prototype', 'constructor'];
class SafeError extends Error {
  constructor() {
    super('TELEGRAM_BAD_REQUEST');
  }
}
const invalid = () => {
  throw new SafeError();
};
function closed(value, required, optional = []) {
  if (
    !value ||
    Object.getPrototypeOf(value) !== Object.prototype ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => FORBIDDEN.includes(key) || (!required.includes(key) && !optional.includes(key)))
  )
    invalid();
}
function canonical(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  return (
    '{' +
    Object.keys(value)
      .sort()
      .map((key) => JSON.stringify(key) + ':' + canonical(value[key]))
      .join(',') +
    '}'
  );
}
function opaque(value, limit = 512) {
  return typeof value === 'string' && value.length <= limit && /^[A-Za-z0-9][A-Za-z0-9._:-]*$/.test(value);
}
function isChatId(value) {
  if (typeof value !== 'string') return false;
  if (/^@[A-Za-z0-9_]{5,32}$/.test(value)) return true;
  if (!/^-?[1-9][0-9]{0,15}$/.test(value)) return false;
  const magnitude = BigInt(value.startsWith('-') ? value.slice(1) : value);
  return magnitude <= 4503599627370495n;
}
function parseRequest(value) {
  closed(value, ['protocol', 'method', 'key', 'operation', 'destination', 'config', 'input', 'secrets'], ['facts', 'externalId']);
  if (
    value.protocol !== 1 ||
    !['preflight', 'execute', 'status'].includes(value.method) ||
    value.operation !== 'notify' ||
    !opaque(value.key) ||
    !DESTINATIONS.includes(value.destination)
  )
    invalid();
  closed(value.config, []);
  closed(value.input, ['requestId', 'requestVersion', 'text']);
  if (
    !opaque(value.input.requestId, 200) ||
    !Number.isSafeInteger(value.input.requestVersion) ||
    value.input.requestVersion < 1 ||
    value.input.text !== TEXT
  )
    invalid();
  if (value.facts !== undefined) {
    closed(value.facts, ['destination', 'capability']);
    if (value.facts.destination !== value.destination || value.facts.capability !== 'generic.notify') invalid();
  }
  if (value.externalId !== undefined && !opaque(value.externalId)) invalid();
  closed(value.secrets, value.method === 'execute' ? ['botToken', 'chatId'] : []);
  if (
    value.method === 'execute' &&
    (typeof value.secrets.botToken !== 'string' ||
      !/^[A-Za-z0-9:_-]{1,512}$/.test(value.secrets.botToken) ||
      !isChatId(value.secrets.chatId))
  )
    invalid();
  // Detach caller-owned secrets/input before any asynchronous boundary.
  return structuredClone(value);
}
function parseWire(bytes) {
  const raw = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes;
  if (!Buffer.isBuffer(raw) || raw.length > MAX_WIRE_BYTES) invalid();
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(raw);
    const value = JSON.parse(text);
    // Core sends canonical JSON. A different encoding/duplicate key is not that wire.
    if (canonical(value) !== text.trim()) invalid();
    return value;
  } catch {
    return invalid();
  }
}
function envelope(value) {
  if (
    !value ||
    value.protocol !== 1 ||
    !['preflight', 'execute', 'status'].includes(value.method) ||
    value.operation !== 'notify' ||
    !opaque(value.key)
  )
    return null;
  return { protocol: 1, method: value.method, key: value.key, operation: value.operation };
}
function sealed(value, reply, diagnostic) {
  const secrets =
    value?.secrets && typeof value.secrets === 'object'
      ? Object.values(value.secrets).filter((part) => typeof part === 'string' && part.length)
      : [];
  function contains(item) {
    if (typeof item === 'string') return secrets.some((secret) => item.includes(secret));
    if (Array.isArray(item)) return item.some(contains);
    return item && typeof item === 'object' ? Object.entries(item).some(([key, part]) => contains(key) || contains(part)) : false;
  }
  if (reply?.externalId && contains(reply.externalId)) {
    reply = { ...reply };
    delete reply.externalId;
  }
  if (contains(reply)) return { reply: null, diagnostic: 'TELEGRAM_UNKNOWN' };
  return { reply, diagnostic };
}
/** Prove mathematical integrality and range from the decimal lexeme, before binary rounding. */
function exactSafeInteger(source) {
  const match = /^(-?)(0|[1-9][0-9]*)(?:\.([0-9]+))?(?:[eE]([+-]?[0-9]+))?$/.exec(source);
  if (!match) return null;
  let digits = (match[2] + (match[3] ?? '')).replace(/^0+/, '');
  if (!digits) return 0;
  const exponent = Number(match[4] ?? '0');
  if (!Number.isSafeInteger(exponent)) return null;
  const scale = exponent - (match[3]?.length ?? 0);
  if (scale < 0) {
    const count = -scale;
    if (count > digits.length || !/^0+$/.test(digits.slice(-count))) return null;
    digits = digits.slice(0, -count);
  } else {
    if (digits.length + scale > 16) return null;
    digits += '0'.repeat(scale);
  }
  if (digits.length > 16) return null;
  const integer = BigInt((match[1] || '') + digits);
  if (integer > 9007199254740991n || integer < -9007199254740991n) return null;
  return Number(integer);
}
/** Detect duplicate keys and invalid critical numbers before JSON.parse loses either. */
function responseJson(text) {
  let at = 0;
  const whitespace = () => {
    while (/[\t\n\r ]/.test(text[at] ?? 'x')) at++;
  };
  function quoted() {
    const first = at++;
    while (at < text.length) {
      if (text[at] === '\\') {
        at += 2;
        continue;
      }
      if (text[at++] === '"') return JSON.parse(text.slice(first, at));
    }
    return invalid();
  }
  function visit(depth, field) {
    if (depth > 16) invalid();
    whitespace();
    if (text[at] === '{') {
      at++;
      whitespace();
      const keys = new Set();
      if (text[at] === '}') {
        at++;
        return;
      }
      while (at < text.length) {
        if (text[at] !== '"') invalid();
        const key = quoted();
        if (keys.has(key) || FORBIDDEN.includes(key)) invalid();
        keys.add(key);
        whitespace();
        if (text[at++] !== ':') invalid();
        visit(depth + 1, key);
        whitespace();
        const delimiter = text[at++];
        if (delimiter === '}') return;
        if (delimiter !== ',') invalid();
        whitespace();
      }
      invalid();
    } else if (text[at] === '[') {
      at++;
      whitespace();
      if (text[at] === ']') {
        at++;
        return;
      }
      while (at < text.length) {
        visit(depth + 1);
        whitespace();
        const delimiter = text[at++];
        if (delimiter === ']') return;
        if (delimiter !== ',') invalid();
      }
      invalid();
    } else if (text[at] === '"') quoted();
    else {
      const token = /^(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(at));
      if (!token) invalid();
      if ((field === 'message_id' || field === 'error_code') && exactSafeInteger(token[0]) === null) invalid();
      at += token[0].length;
    }
  }
  visit(0);
  whitespace();
  if (at !== text.length) invalid();
  return JSON.parse(text);
}
function acknowledgement(outcome) {
  try {
    if (!outcome || outcome.complete !== true || !Number.isInteger(outcome.statusCode)) return { state: 'unknown' };
    const bytes = typeof outcome.body === 'string' ? Buffer.from(outcome.body, 'utf8') : outcome.body;
    if (!Buffer.isBuffer(bytes) || bytes.length > MAX_RESPONSE_BYTES) return { state: 'unknown' };
    const value = responseJson(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
    if (!value || Object.getPrototypeOf(value) !== Object.prototype) return { state: 'unknown' };
    if (
      outcome.statusCode >= 200 &&
      outcome.statusCode < 300 &&
      value.ok === true &&
      !Object.hasOwn(value, 'error_code') &&
      value.result &&
      Object.getPrototypeOf(value.result) === Object.prototype &&
      Number.isSafeInteger(value.result.message_id) &&
      value.result.message_id > 0
    )
      return { state: 'succeeded', externalId: String(value.result.message_id) };
    if (
      [400, 401, 403, 404, 429].includes(outcome.statusCode) &&
      value.ok === false &&
      !Object.hasOwn(value, 'result') &&
      value.error_code === outcome.statusCode
    )
      return { state: 'rejected' };
    return { state: 'unknown' };
  } catch {
    return { state: 'unknown' };
  }
}
/** Production always uses a single fixed-origin HTTPS POST. Ports below are code-only test seams. */
function postTelegram(input, { requestFactory = https.request, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  return new Promise((resolve, reject) => {
    let settled = false,
      timer,
      request,
      response;
    function finish(outcome) {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimer(timer);
      if (outcome) resolve(outcome);
      else {
        reject(new Error('TELEGRAM_UNKNOWN'));
        try {
          response?.destroy();
        } catch {
          /* No raw transport error escapes. */
        }
        try {
          request?.destroy();
        } catch {
          /* No raw transport error escapes. */
        }
      }
    }
    try {
      const body = Buffer.from(JSON.stringify({ chat_id: input.chatId, text: TEXT }), 'utf8');
      request = requestFactory(
        {
          protocol: 'https:',
          hostname: 'api.telegram.org',
          port: 443,
          method: 'POST',
          path: '/bot' + input.botToken + '/sendMessage',
          rejectUnauthorized: true,
          agent: false,
          headers: { 'content-type': 'application/json', 'content-length': body.length },
        },
        (incoming) => {
          response = incoming;
          const chunks = [];
          let size = 0;
          incoming.on('error', () => finish());
          incoming.on('aborted', () => finish());
          incoming.on('data', (part) => {
            if (settled) return;
            const bytes = Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8');
            size += bytes.length;
            if (size > MAX_RESPONSE_BYTES) {
              finish();
              return;
            }
            chunks.push(bytes);
          });
          incoming.on('end', () =>
            finish({ statusCode: incoming.statusCode, complete: incoming.complete === true, body: Buffer.concat(chunks) }),
          );
          incoming.on('close', () => {
            if (!settled) finish();
          });
        },
      );
      request.on('error', () => finish());
      if (!settled) {
        timer = setTimer(() => finish(), HTTP_TIMEOUT_MS);
        request.end(body);
      }
    } catch {
      finish();
    }
  });
}
async function handle(value, post = postTelegram) {
  let request;
  try {
    request = parseRequest(value);
  } catch {
    const base = envelope(value);
    const reply = base
      ? {
          ...base,
          ...(base.method === 'preflight'
            ? { state: 'unavailable', reason: 'unsupported' }
            : { state: base.method === 'status' ? 'unknown' : 'rejected' }),
        }
      : null;
    return sealed(value, reply, 'TELEGRAM_BAD_REQUEST');
  }
  const base = envelope(request);
  if (request.method === 'preflight')
    return sealed(request, {
      ...base,
      state: 'ready',
      checked: ['runtime', 'config', 'connection'],
      facts: { destination: request.destination, capability: 'generic.notify' },
    });
  if (request.method === 'status') return sealed(request, { ...base, state: 'unknown' }, 'TELEGRAM_UNKNOWN');
  let result;
  try {
    result = acknowledgement(await post(Object.freeze({ botToken: request.secrets.botToken, chatId: request.secrets.chatId, text: TEXT })));
  } catch {
    result = { state: 'unknown' };
  }
  if (result.state === 'succeeded')
    return sealed(request, { ...base, state: 'succeeded', output: { accepted: true }, artifacts: {}, externalId: result.externalId });
  return sealed(request, { ...base, state: result.state }, result.state === 'rejected' ? 'TELEGRAM_REJECTED' : 'TELEGRAM_UNKNOWN');
}
async function run(stdin, stdout, stderr, post = postTelegram) {
  try {
    const chunks = [];
    let size = 0;
    for await (const part of stdin) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8');
      size += chunk.length;
      if (size > MAX_WIRE_BYTES) invalid();
      chunks.push(chunk);
    }
    const result = await handle(parseWire(Buffer.concat(chunks)), post);
    if (result.diagnostic) stderr.write(result.diagnostic + '\n');
    if (result.reply) {
      stdout.write(canonical(result.reply));
      return 0;
    }
    return 2;
  } catch {
    stderr.write('TELEGRAM_BAD_REQUEST\n');
    return 2;
  }
}
module.exports = {
  TEXT,
  DESTINATIONS,
  MAX_WIRE_BYTES,
  MAX_RESPONSE_BYTES,
  HTTP_TIMEOUT_MS,
  canonical,
  parseRequest,
  parseWire,
  isChatId,
  acknowledgement,
  postTelegram,
  handle,
  run,
};
if (require.main === module)
  void run(process.stdin, process.stdout, process.stderr).then(
    (code) => {
      process.exitCode = code;
    },
    () => {
      process.stderr.write('TELEGRAM_UNKNOWN\n');
      process.exitCode = 2;
    },
  );
