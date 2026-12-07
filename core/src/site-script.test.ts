import assert from 'node:assert/strict';
import test from 'node:test';
import { parseSiteScript } from './sites/script.js';

const read = {
  version: 1,
  operation: 'list',
  access: 'read',
  capability: 'site.read',
  routes: [{ id: 'list', origin: 'https://jobs.example', path: '/items', method: 'GET', effect: 'read' }],
  steps: [
    { kind: 'request', route: 'list', next: 1 },
    { kind: 'assert', check: 'list-present', next: 2 },
    { kind: 'extract', field: 'items', next: 3 },
    { kind: 'next', cursor: 'page' },
  ],
};

const write = {
  version: 1,
  operation: 'reply',
  access: 'write',
  capability: 'site.reply',
  routes: [
    { id: 'list', origin: 'https://jobs.example', path: '/items', method: 'GET', effect: 'read' },
    { id: 'reply', origin: 'https://jobs.example', path: '/messages', method: 'POST', effect: 'write' },
  ],
  steps: [
    { kind: 'request', route: 'list', next: 1 },
    { kind: 'assert', check: 'chat-present', next: 2 },
    { kind: 'fill', field: 'body', param: 'text', next: 3 },
    { kind: 'submit', route: 'reply' },
  ],
};

const parse = (value: unknown) => parseSiteScript(JSON.stringify(value));
const ok = (value: unknown) => assert.equal(parse(value).ok, true);
const bad = (value: unknown) => assert.equal(parse(value).ok, false);

test('accepts a bounded read operation and a write operation', () => {
  ok(read);
  ok(write);
});

test('accepts a write capability that differs from the operation ID', () => {
  assert.equal(parse({ ...write, operation: 'reply', capability: 'site.send' }).ok, true);
});

test('allows read as an operation ID with an independent write capability', () => {
  assert.equal(parse({ ...write, operation: 'read', capability: 'site.send' }).ok, true);
});

test('does not allow site.read for a write operation', () => {
  assert.equal(parse({ ...write, operation: 'reply', capability: 'site.read' }).ok, false);
});

test('accepts JSON.stringify and two-space JSON with an optional newline', () => {
  const json = JSON.stringify(read, null, 2).replaceAll('\n', '\r\n') + '\r\n';
  assert.equal(parseSiteScript(json).ok, true);
});

test('freezes the parsed script, lists, and nested entries', () => {
  const result = parseSiteScript(JSON.stringify(read));
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.ok(Object.isFrozen(result.script));
  assert.ok(Object.isFrozen(result.script.routes));
  assert.ok(Object.isFrozen(result.script.routes[0]));
  assert.ok(Object.isFrozen(result.script.steps));
  assert.ok(Object.isFrozen(result.script.steps[0]));
});

test('rejects invalid JSON, duplicate keys, and non-canonical encodings', () => {
  assert.equal(parseSiteScript('{').ok, false);
  assert.equal(parseSiteScript('{"version":1,"version":1}').ok, false);
  assert.equal(parseSiteScript(JSON.stringify(read).replace('"version":1,', '"version":1,"version":1,')).ok, false);
  assert.equal(parseSiteScript(JSON.stringify(read).replace('"list"', '\\u006cist')).ok, false);
  const deep = `{"unexpected":${'['.repeat(10_000)}0${']'.repeat(10_000)}}`;
  assert.equal(parseSiteScript(deep).ok, false);
  const diagnostic = parseSiteScript(JSON.stringify({ ...read, unexpected: 'do-not-echo-this-value' }));
  assert.equal(diagnostic.ok, false);
  if (!diagnostic.ok) assert.equal(JSON.stringify(diagnostic).includes('do-not-echo-this-value'), false);
});

test('enforces input, route, and step limits', () => {
  assert.equal(parseSiteScript(' '.repeat(65_537)).ok, false);
  assert.equal(parseSiteScript(JSON.stringify(read).replace('"list"', `"${'é'.repeat(33_000)}"`)).ok, false);
  bad({ ...read, routes: Array.from({ length: 17 }, (_, i) => ({ ...read.routes[0], id: `route-${i}` })) });
  bad({ ...read, steps: Array.from({ length: 65 }, () => ({ kind: 'halt', reason: 'drift' })) });
});

test('rejects unsupported versions, unknown kinds, extra keys, and wrong types', () => {
  bad({ ...read, version: 2 });
  bad({ ...read, unexpected: true });
  bad({ ...read, routes: [{ ...read.routes[0], extra: true }] });
  bad({ ...read, steps: [{ kind: 'run-code', source: 'anything' }] });
  bad({ ...read, steps: [{ kind: 'request', route: 'list', next: '1' }] });
  bad({ ...read, operation: 'constructor' });
  bad({ ...read, operation: 'prototype' });
});

test('rejects routes with credentials, ports, IPs, local names, or non-HTTPS origins', () => {
  for (const origin of [
    'https://user:pass@jobs.example',
    'https://jobs.example:443',
    'https://127.0.0.1',
    'https://jobs.localhost',
    'https://jobs.local',
    'https://jobs.internal',
    'http://jobs.example',
  ]) {
    bad({ ...read, routes: [{ ...read.routes[0], origin }] });
  }
});

test('rejects malformed or templated paths', () => {
  for (const path of ['/items/{id}', '/items/%2Fmessages', '/items//messages', '/items?x=1', '/items/../x']) {
    bad({ ...read, routes: [{ ...read.routes[0], path }] });
  }
});

test('rejects missing route references and duplicate endpoint declarations', () => {
  bad({ ...read, steps: [{ kind: 'request', route: 'missing', next: 1 }, ...read.steps.slice(1)] });
  bad({
    ...write,
    routes: [...write.routes, { ...write.routes[1], id: 'other' }],
  });
});

test('allows a declared GET write only through submit', () => {
  const getWrite = {
    ...write,
    routes: [write.routes[0], { ...write.routes[1], method: 'GET', effect: 'write' }],
  };
  ok(getWrite);
  bad({
    ...getWrite,
    steps: [{ kind: 'request', route: 'reply', next: 1 }, ...getWrite.steps.slice(1)],
  });
});

test('requires a valid capability and prevents write effects in read operations', () => {
  bad({ ...read, capability: 'site.reply' });
  bad({ ...write, access: 'read', capability: 'site.read' });
  bad({
    ...read,
    routes: [{ ...read.routes[0], method: 'POST' }],
  });
  bad({ ...read, steps: [...read.steps.slice(0, 3), { kind: 'submit', route: 'list' }] });
  bad({
    ...read,
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'assert', check: 'ready', next: 2 },
      { kind: 'fill', field: 'body', param: 'text', next: 3 },
      { kind: 'done' },
    ],
  });
});

test('rejects backward edges, fractional or out-of-range targets, and unreachable steps', () => {
  bad({ ...read, steps: [{ kind: 'request', route: 'list', next: 0 }, ...read.steps.slice(1)] });
  bad({ ...read, steps: [{ kind: 'request', route: 'list', next: 1.5 }, ...read.steps.slice(1)] });
  bad({ ...read, steps: [{ kind: 'request', route: 'list', next: 4 }, ...read.steps.slice(1)] });
  bad({ ...read, steps: [...read.steps, { kind: 'halt', reason: 'drift' }] });
});

test('requires an observation before checks and a successful check before extraction', () => {
  bad({ ...read, steps: [{ kind: 'assert', check: 'ready', next: 1 }, ...read.steps.slice(1)] });
  bad({
    ...read,
    steps: [{ kind: 'request', route: 'list', next: 1 }, { kind: 'extract', field: 'items', next: 2 }, ...read.steps.slice(2)],
  });
});

test('requires checks on every path reaching a merge', () => {
  const script = {
    ...read,
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'branch', check: 'has-items', yes: 3, no: 2 },
      { kind: 'branch', check: 'other', yes: 4, no: 5 },
      { kind: 'assert', check: 'items-ready', next: 4 },
      { kind: 'extract', field: 'items', next: 6 },
      { kind: 'halt', reason: 'drift' },
      { kind: 'done' },
    ],
  };
  bad(script);
});

test('accepts branches with a manual halt and a checked successful path', () => {
  const script = {
    ...read,
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'assert', check: 'list-present', next: 2 },
      { kind: 'branch', check: 'needs-login', yes: 3, no: 4 },
      { kind: 'halt', reason: 'login' },
      { kind: 'done' },
    ],
  };
  ok(script);
});

test('accepts a DAG with converging paths and independent sites', () => {
  const converging = {
    ...read,
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'assert', check: 'list-present', next: 2 },
      { kind: 'branch', check: 'has-items', yes: 3, no: 4 },
      { kind: 'assert', check: 'items-valid', next: 5 },
      { kind: 'assert', check: 'empty-valid', next: 5 },
      { kind: 'done' },
    ],
  };
  ok(converging);
  const independent = {
    ...read,
    routes: [{ ...read.routes[0], origin: 'https://mail.example' }],
  };
  ok(independent);
});

test('rejects next without extraction, an operation with only halt, and two sequential submits', () => {
  bad({
    ...read,
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'assert', check: 'list-present', next: 2 },
      { kind: 'next', cursor: 'page' },
    ],
  });
  bad({ ...read, steps: [{ kind: 'halt', reason: 'unsupported' }] });
  bad({
    ...write,
    steps: [
      { kind: 'request', route: 'list', next: 1 },
      { kind: 'assert', check: 'ready', next: 2 },
      { kind: 'submit', route: 'reply' },
      { kind: 'submit', route: 'reply' },
    ],
  });
});
