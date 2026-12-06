import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { inspect, install } from '../../../core/src/adapters/packages.js';
import { validate } from '../../../core/src/adapters/schema.js';
import type { AdapterPreview, AdapterRequest, Json } from '../../../core/src/model/adapters.js';

const root = path.dirname(fileURLToPath(import.meta.url));
const python = process.env.HARNESS_TEST_PYTHON ?? 'C:/Python312/python.exe';
const connectionId = 'c233b406-c8ee-4f2e-8e5e-2b18c207166a';
const contact = 'https://github.com/GoodGame563/purpleflow';
const driver = `import runpy,sys,io,json
for stream in (sys.stdin,sys.stdout,sys.stderr): stream.reconfigure(encoding='utf-8')
m=runpy.run_path(sys.argv[1])
class Opener:
 def open(self,request,timeout):
  response=io.BytesIO(sys.argv[2].encode('utf-8'))
  response.status=200
  response.geturl=lambda:request.full_url
  return response
raise SystemExit(m['run'](sys.stdin,sys.stdout,sys.stderr,opener=Opener(),connection_probe=lambda:None))
`;

function cli(preview: AdapterPreview, request: AdapterRequest, response: unknown) {
  const operation = preview.manifest.operations.find((op) => op.id === request.operation)!;
  assert.equal(validate(preview.manifest.config, request.config), null);
  assert.equal(validate(operation.input, request.input), null);
  const result = spawnSync(python, ['-I', '-B', '-c', driver, path.join(preview.installedPath!, 'main.py'), JSON.stringify(response)], {
    input: JSON.stringify(request),
    encoding: 'utf8',
    timeout: 10000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' },
  });
  assert.equal(result.status, 0, result.stderr);
  const reply = JSON.parse(result.stdout) as Record<string, unknown>;
  assert.equal(reply.protocol, 1);
  assert.equal(reply.key, request.key);
  assert.equal(reply.method, request.method);
  assert.equal(reply.operation, request.operation);
  if (reply.state === 'succeeded') {
    assert.equal(validate(operation.output, reply.output), null);
    assert.deepEqual(reply.artifacts, {});
    assert.deepEqual(Object.keys(reply).sort(), ['artifacts', 'key', 'method', 'operation', 'output', 'protocol', 'state']);
  }
  return { reply, diagnostic: result.stderr };
}

test('real HH package passes Core inspector/install and installed CLI emits schema-valid read replies', async (t) => {
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'harness-hh-package-'));
  t.after(() => {
    assert.ok(path.resolve(temporary).startsWith(`${path.resolve(os.tmpdir())}${path.sep}harness-hh-package-`));
    fs.rmSync(temporary, { recursive: true, force: true });
  });
  const source = path.join(temporary, 'source');
  const profile = path.join(temporary, 'profile');
  fs.mkdirSync(source);
  fs.mkdirSync(profile);
  for (const file of ['adapter.json', 'main.py']) fs.copyFileSync(path.join(root, file), path.join(source, file));
  const preview = await inspect(source, python, profile);
  assert.equal(preview.manifest.id, 'headhunter-public');
  assert.deepEqual(
    preview.manifest.operations.map((operation) => operation.id),
    ['search', 'get'],
  );
  assert.deepEqual(preview.manifest.secretNames, []);
  assert.ok(preview.manifest.operations.every((op) => op.access === 'read' && op.capability === 'site.read' && op.retry.limit === 0));
  await install(preview);
  t.diagnostic(`package digest ${preview.digest}`);
  if (process.env.HARNESS_HH_EVIDENCE_DIR) {
    const evidence = path.resolve(process.env.HARNESS_HH_EVIDENCE_DIR);
    fs.mkdirSync(evidence, { recursive: true });
    fs.writeFileSync(
      path.join(evidence, 'package-inspection.json'),
      JSON.stringify(
        {
          digest: preview.digest,
          runtimePath: preview.runtimePath,
          runtimeHash: preview.runtimeHash,
          files: preview.fileHashes,
          operations: preview.manifest.operations.map(({ id, access, capability }) => ({ id, access, capability })),
        },
        null,
        2,
      ),
    );
  }
  assert.equal(preview.fileHashes.length, 1);
  const request: AdapterRequest = {
    protocol: 1,
    method: 'execute',
    key: 'hh-fixture-search',
    operation: 'search',
    connectionId,
    destination: 'https://api.hh.ru',
    config: { projectContact: contact },
    input: { text: 'Python', date_from: '2020-01-01T00:00:00Z', date_to: '2020-01-02T00:00:00Z', per_page: 100, firstPageOfPass: true },
    secrets: {},
  };
  const first = cli(preview, request, {
    page: 0,
    pages: 1,
    per_page: 100,
    found: 1,
    items: [{ id: '101', name: 'Engineer', snippet: { requirement: 'Python', responsibility: null } }],
  });
  assert.equal(first.reply.state, 'succeeded');
  const output = first.reply.output as { next: string; items: unknown[] };
  assert.equal(output.items.length, 1);
  const terminal = cli(
    preview,
    {
      ...request,
      key: 'hh-fixture-terminal',
      input: { ...(request.input as Record<string, Json>), cursor: output.next, firstPageOfPass: false },
    },
    {},
  );
  assert.deepEqual(terminal.reply.output, { items: [], coverage: 'partial' });
  const inconsistent = cli(preview, request, { page: 0, pages: 1, per_page: 100, found: 1, items: [] });
  assert.equal(inconsistent.reply.state, 'rejected');
  assert.equal(Object.hasOwn(inconsistent.reply, 'output'), false);
  assert.match(inconsistent.diagnostic, /^HH_SCHEMA\r?\n$/);
  const damagedWindow = JSON.parse(output.next) as Record<string, unknown>;
  damagedWindow.to = '2020-01-03T00:00:00Z';
  const outsideWindow = cli(
    preview,
    { ...request, input: { ...(request.input as Record<string, Json>), cursor: JSON.stringify(damagedWindow), firstPageOfPass: false } },
    {},
  );
  assert.equal(outsideWindow.reply.state, 'rejected');
  assert.equal(Object.hasOwn(outsideWindow.reply, 'output'), false);
  assert.match(outsideWindow.diagnostic, /^HH_BAD_REQUEST\r?\n$/);
  const knownEmpty = cli(preview, request, { page: 0, pages: 0, per_page: 100, found: 0, items: [] });
  assert.equal(knownEmpty.reply.state, 'succeeded');
  assert.equal((knownEmpty.reply.output as { items: unknown[] }).items.length, 0);
  const detailRequest = { ...request, key: 'hh-fixture-detail', operation: 'get', input: { id: '101', firstPageOfPass: true } };
  const detail = cli(preview, detailRequest, { id: '101', name: 'Инженер', description: '<p>Разработка инструментов</p>' });
  assert.equal(detail.reply.state, 'succeeded');
  assert.equal((detail.reply.output as { items: { fields: { title: string } }[] }).items[0].fields.title, 'Инженер');
  const rejected = cli(preview, detailRequest, { id: '102', name: 'Wrong vacancy', description: 'Different' });
  assert.equal(rejected.reply.state, 'rejected');
  assert.deepEqual(Object.keys(rejected.reply).sort(), ['key', 'method', 'operation', 'protocol', 'state']);
  assert.match(rejected.diagnostic, /^HH_SCHEMA\r?\n$/);
  const preflight = cli(preview, { ...request, method: 'preflight' }, {});
  assert.equal(preflight.reply.state, 'ready');
  assert.deepEqual(preflight.reply.checked, ['runtime', 'config', 'connection']);
  assert.equal(preflight.diagnostic, '');
});
