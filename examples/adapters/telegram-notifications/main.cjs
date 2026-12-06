'use strict';
const DESTINATIONS = ['https://api.telegram.org', 'https://api.telegram.org/'];
const TEXT = 'Harness: требуется ваше участие. Откройте центр запросов.';
const MAX_WIRE_BYTES = 1024 * 1024;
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
async function handle(value) {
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
  // No status lookup or idempotency is advertised. Execute is completed in the next slice.
  return sealed(request, { ...base, state: 'unknown' }, 'TELEGRAM_UNKNOWN');
}
async function run(stdin, stdout, stderr) {
  try {
    const chunks = [];
    let size = 0;
    for await (const part of stdin) {
      const chunk = Buffer.isBuffer(part) ? part : Buffer.from(part, 'utf8');
      size += chunk.length;
      if (size > MAX_WIRE_BYTES) invalid();
      chunks.push(chunk);
    }
    const result = await handle(parseWire(Buffer.concat(chunks)));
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
module.exports = { TEXT, DESTINATIONS, MAX_WIRE_BYTES, canonical, parseRequest, parseWire, isChatId, handle, run };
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
