import type { IncomingMessage, ServerResponse } from 'node:http';
import { parseUniqueJson } from '../../../core/src/adapters/manifest';
import type { JobAgentReadResponse } from '../../../core/src/services/job-agent-read';

export interface JobAgentMcpPort {
  assertCurrent(): void;
  call(token: string, raw?: string): Promise<boolean | JobAgentReadResponse>;
}
function assertPort(port: JobAgentMcpPort): void {
  const result = port.assertCurrent() as unknown;
  if (result !== undefined) {
    void Promise.resolve(result).catch(() => undefined);
    throw new Error('UNAVAILABLE');
  }
}
const opaque = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$', maxLength: 128 };
export const JOBS_READ_TOOL = {
  name: 'jobs_read',
  description:
    'Read only the sources and collections assigned by the owner to this answer. Registered reads are explicit; no import or write permission.',
  inputSchema: {
    type: 'object',
    oneOf: [
      {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'collection'],
        properties: {
          action: { const: 'list' },
          collection: { enum: ['vacancy', 'recruiter-message', 'mail', 'queue', 'rules'] },
          cursor: opaque,
          limit: { type: 'integer', minimum: 1, maximum: 50 },
        },
      },
      { type: 'object', additionalProperties: false, required: ['action', 'ref'], properties: { action: { const: 'get' }, ref: opaque } },
      {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'operationRef', 'intent'],
        properties: { action: { const: 'adapter-read' }, operationRef: opaque, intent: opaque },
      },
      {
        type: 'object',
        additionalProperties: false,
        required: ['action', 'intent'],
        properties: { action: { const: 'adapter-result' }, intent: opaque },
      },
    ],
  },
};
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
function exact(value: unknown, required: string[], optional: string[] = []): asserts value is Record<string, unknown> {
  if (
    !object(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw new Error('INVALID_REQUEST');
}
function parse(raw: string): Record<string, unknown> {
  let depth = 0,
    quoted = false,
    escaped = false;
  for (const char of raw) {
    if (quoted) {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quoted = false;
    } else if (char === '"') quoted = true;
    else if (char === '[' || char === '{') {
      if (++depth > 20) throw new Error('INVALID_REQUEST');
    } else if (char === ']' || char === '}') {
      if (--depth < 0) throw new Error('INVALID_REQUEST');
    }
  }
  if (quoted || depth !== 0) throw new Error('INVALID_REQUEST');
  parseUniqueJson(raw);
  const message: unknown = JSON.parse(raw);
  exact(message, ['jsonrpc', 'method'], ['id', 'params']);
  if (
    message.jsonrpc !== '2.0' ||
    typeof message.method !== 'string' ||
    (Object.hasOwn(message, 'id') &&
      !(
        (typeof message.id === 'number' && Number.isSafeInteger(message.id)) ||
        (typeof message.id === 'string' && message.id.length <= 128)
      ))
  )
    throw new Error('INVALID_REQUEST');
  return message;
}

/** New route on the existing listener, never a second server or a renderer Core API. */
export function handleJobAgentMcp(req: IncomingMessage, res: ServerResponse, capture: () => JobAgentMcpPort | null): void {
  const reply = (status: number, body?: unknown) => {
    if (!res.writableEnded && !res.destroyed)
      res
        .writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        .end(body === undefined ? undefined : JSON.stringify(body));
  };
  if (req.method !== 'POST') {
    reply(405);
    return;
  }
  if (req.headers.origin || !/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    reply(403);
    return;
  }
  const match = /^Bearer ([A-Za-z0-9_-]{43})$/.exec(req.headers.authorization ?? '');
  if (!match) {
    reply(401);
    return;
  }
  let port: JobAgentMcpPort | null;
  try {
    port = capture();
    if (port && typeof (port as unknown as { then?: unknown }).then === 'function') {
      void Promise.resolve(port).catch(() => undefined);
      port = null;
    }
  } catch {
    port = null;
  }
  if (!port) {
    reply(503);
    return;
  }
  const chunks: Buffer[] = [];
  let size = 0;
  req.on('data', (chunk: Buffer) => {
    size += chunk.length;
    if (size > 70 * 1024) {
      reply(413);
      req.destroy();
    } else chunks.push(chunk);
  });
  req.on('error', () => reply(400));
  req.on('end', async () => {
    let message: Record<string, unknown>;
    try {
      message = parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
    } catch {
      reply(400, { jsonrpc: '2.0', id: null, error: { code: -32600, message: 'Invalid request' } });
      return;
    }
    const result = (value: unknown) => reply(200, { jsonrpc: '2.0', id: message.id ?? null, result: value });
    let dispatched = false;
    try {
      assertPort(port);
      if ((await port.call(match[1])) !== true) {
        reply(401);
        return;
      }
      assertPort(port);
      if (message.method === 'notifications/initialized' && !Object.hasOwn(message, 'id')) {
        if (message.params !== undefined) exact(message.params, []);
        reply(202);
        return;
      }
      if (!Object.hasOwn(message, 'id')) throw new Error('INVALID_REQUEST');
      if (message.method === 'initialize') {
        exact(message.params, ['protocolVersion', 'capabilities', 'clientInfo']);
        if (
          typeof message.params.protocolVersion !== 'string' ||
          message.params.protocolVersion.length > 32 ||
          !object(message.params.capabilities) ||
          !object(message.params.clientInfo)
        )
          throw new Error('INVALID_REQUEST');
        result({
          protocolVersion: message.params.protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'purpleflow-jobs', version: '1' },
        });
      } else if (message.method === 'ping' || message.method === 'tools/list') {
        if (message.params !== undefined) exact(message.params, []);
        result(message.method === 'ping' ? {} : { tools: [JOBS_READ_TOOL] });
      } else if (message.method === 'tools/call') {
        exact(message.params, ['name', 'arguments']);
        if (message.params.name !== 'jobs_read' || !object(message.params.arguments)) throw new Error('INVALID_REQUEST');
        assertPort(port);
        dispatched = true;
        const answer = await port.call(match[1], JSON.stringify(message.params.arguments));
        assertPort(port);
        if (!object(answer) || typeof answer.ok !== 'boolean' || Buffer.byteLength(JSON.stringify(answer)) > 65536)
          throw new Error('INVALID_REPLY');
        result({ content: [{ type: 'text', text: JSON.stringify(answer) }], isError: !answer.ok });
      } else reply(200, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not found' } });
    } catch {
      const args = object(message.params) && object(message.params.arguments) ? message.params.arguments : null;
      if (dispatched) {
        const answer =
          args?.action === 'adapter-read' && typeof args.intent === 'string' && /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(args.intent)
            ? { ok: false, code: 'unknown', intent: args.intent }
            : { ok: false, code: 'unavailable' };
        result({ content: [{ type: 'text', text: JSON.stringify(answer) }], isError: true });
      } else reply(200, { jsonrpc: '2.0', id: message.id ?? null, error: { code: -32600, message: 'Request unavailable' } });
    }
  });
}
